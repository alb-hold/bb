import type { ThreadListIndicatorKind } from "@bb/client-core";
import { ThreadActivityLabel } from "@/components/thread/ThreadActivityLabel";
import { preloadThreadSecondaryPanel } from "@/components/secondary-panel/lazySecondaryPanelComponents";
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import type { ProviderInfo } from "@bb/domain";
import { getProviderIconInfo } from "@/lib/provider-icon";
import { ThreadLeadingMark } from "@bb/shared-ui/thread-mode-glyph";
import { Button } from "@bb/shared-ui/button";
import { useAtomValue } from "jotai";
import type {
  PluginBoundThreadAction,
  PluginThreadActionEntry,
  PluginThreadActionsInlineItem,
} from "@get-bb/plugin-sdk";
import { COARSE_POINTER_TOOLBAR_ACTION_BUTTON_CLASS } from "@bb/shared-ui/coarse-pointer-sizing";
import { Icon } from "@bb/shared-ui/icon";
import { observeSharedResize } from "@bb/shared-ui/lib/shared-resize-observer";
import {
  SPLIT_BUTTON_DESTRUCTIVE_CLASS,
  SplitButton,
} from "@/components/ui/split-button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb/shared-ui/tooltip";
import { ThreadActionLabel } from "@/components/thread/ThreadActionMenuItems";
import {
  AppPageHeader,
  HEADER_ICON_BUTTON_CLASS,
  HEADER_PANE_ACTION_ICON_BUTTON_CLASS,
} from "@/components/layout/AppPageHeader";
import {
  getBbDesktopInfo,
  MACOS_TITLE_BAR_TRAILING_TOGGLE_CLASS,
  MACOS_WINDOW_NO_DRAG_CLASS,
  shouldUseMacosDesktopChrome,
} from "@/lib/bb-desktop";
import { useIsSidebarFramed } from "@/components/ui/sidebar.js";
import { cn } from "@bb/shared-ui/lib/utils";
import {
  useAppCommandRunner,
  useAppCommandHandler,
  useAppCommandShortcut,
} from "@/components/commands/AppCommandProvider";
import { useSidebarRename } from "@/components/sidebar/SidebarInlineRename";
import { useThreadActions } from "@/components/thread/ThreadActionsProvider";
import { ThreadTitle } from "@/components/thread/ThreadTitleMentions";
import {
  PluginThreadHeaderTitle,
  usePluginThreadHeaderTitle,
} from "@/components/plugin/PluginThreadHeaderTitle";
import { ThreadStatusGlyph } from "@/components/thread/ThreadStatusGlyph";
import { ThreadUsageAndAgents } from "@/components/thread/ThreadUsageSummary";
import { useThreadHeaderActionEntries } from "@/lib/thread-actions/thread-action-registry";
import { SecondaryPanelHostLayoutContext } from "@/components/secondary-panel/SecondaryPanelHostLayoutContext";
import {
  RIGHT_PANEL_TOGGLE_BUTTON_CLASS,
  RIGHT_PANEL_TOGGLE_ICON_NAME,
  RIGHT_PANEL_TOGGLE_SHORTCUT_HINT_CLASS,
} from "@/components/secondary-panel/panelToggleControlState";
import { AppCommandShortcutHint } from "@/components/commands/AppCommandShortcutHint";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@bb/shared-ui/chrome-style-tokens";
import { useIsCompactViewport } from "@bb/shared-ui/hooks/use-compact-viewport";
import { dimInactiveSplitsAtom } from "@/lib/split-layout/atoms";
import {
  CONTEXT_INACTIVE_TEXT_CLASS,
  CONTEXT_SELECTION_SURFACE_CLASS,
} from "@bb/shared-ui/context-selection";
import { usePaneContext } from "./PaneContext";
import { PaneMaximizeButton } from "./PaneMaximizeButton";

const THREAD_HEADER_ACTION_BUTTON_CLASS = cn(
  COARSE_POINTER_TOOLBAR_ACTION_BUTTON_CLASS,
  "border-border/70 bg-transparent font-normal hover:bg-state-hover",
);
const NARROW_SPLIT_HEADER_MAX_WIDTH = 560;
const INTERACTIVE_TITLE_TARGET_SELECTOR =
  "a, button, input, select, textarea, label, [role='button'], [role='link'], [contenteditable='true']";

function HeaderActionButtonContent({
  action,
}: {
  action: PluginBoundThreadAction;
}) {
  return (
    <>
      <Icon name={action.icon} aria-hidden="true" />
      {action.label}
    </>
  );
}

function HeaderActionTooltip({
  detail,
  children,
}: {
  detail: string | undefined;
  children: ReactNode;
}) {
  if (detail === undefined) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">{children}</span>
      </TooltipTrigger>
      <TooltipContent>{detail}</TooltipContent>
    </Tooltip>
  );
}

function isInteractiveTitleTarget(event: ReactPointerEvent): boolean {
  if (!(event.target instanceof Element)) return false;
  const interactive = event.target.closest(INTERACTIVE_TITLE_TARGET_SELECTOR);
  return interactive !== null && event.currentTarget.contains(interactive);
}

export interface ThreadDetailHeaderActionsMenuArgs {
  includeResponsiveActions: boolean;
  terminalSearchActions: PluginThreadActionsInlineItem[];
  headerActions: readonly PluginThreadActionEntry[];
  requestRename: (threadId: string) => void;
  onCloseAutoFocus: (event: Event) => void;
}

interface ThreadDetailHeaderProps {
  actionsMenu: ((args: ThreadDetailHeaderActionsMenuArgs) => ReactNode) | null;
  contextCardButton?: ReactNode;
  environmentId: string | null;
  isSecondaryPanelOpen: boolean;
  onClosePane?: () => void;
  onToggleSecondaryPanel: () => void;
  pluginActions?: ReactNode;
  thread: { id: string; projectId: string };
  threadTitle: string;
  activityIndicator?: ThreadListIndicatorKind;
  needsInput?: boolean;
  checkTerminal?: boolean;
  hasNativeTerminal?: boolean;
  nativeActivityTargetRef?: Ref<HTMLDivElement>;
  workspaceOpenButton?: ReactNode;
  providerId?: string | null;
  provider?: ProviderInfo | null;
  nativeTerminal?: boolean;
  environmentIsWorktree?: boolean;
}

function ThreadDetailHeaderActionsMenu({
  actionsMenu,
  args,
}: {
  actionsMenu: NonNullable<ThreadDetailHeaderProps["actionsMenu"]>;
  args: ThreadDetailHeaderActionsMenuArgs;
}) {
  return actionsMenu(args);
}

export function ThreadDetailHeader({
  actionsMenu,
  environmentId,
  isSecondaryPanelOpen,
  onClosePane,
  onToggleSecondaryPanel,
  pluginActions,
  thread,
  threadTitle,
  activityIndicator = "none",
  needsInput = false,
  checkTerminal = false,
  hasNativeTerminal = false,
  nativeActivityTargetRef,
  workspaceOpenButton,
  contextCardButton,
  providerId = null,
  provider = null,
  nativeTerminal = false,
  environmentIsWorktree = false,
}: ThreadDetailHeaderProps) {
  const isWorktree = environmentIsWorktree && !nativeTerminal;
  const ProviderMark = getProviderIconInfo(
    "agent",
    providerId ?? "",
    provider,
  )?.icon;
  const identityLeadingMark =
    providerId === null && !nativeTerminal && !environmentIsWorktree ? null : (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <ThreadLeadingMark
          nativeTerminal={nativeTerminal}
          isWorktree={isWorktree}
          providerName={provider?.displayName ?? null}
        >
          {ProviderMark ? <ProviderMark className="size-4" /> : null}
        </ThreadLeadingMark>
      </span>
    );
  const commandRunner = useAppCommandRunner();
  const findShortcut = useAppCommandShortcut("terminal.find");
  const isCompactViewport = useIsCompactViewport();
  const threadId = thread.id;
  const headerActions = useThreadHeaderActionEntries(thread);
  const pluginTitle = usePluginThreadHeaderTitle();
  const pluginTitleSlot =
    pluginTitle.kind === "plugin" ? pluginTitle.registration : null;
  const [primaryAction, ...secondaryActions] = headerActions;
  const { renameThreadAsync } = useThreadActions();
  const handleRename = useCallback(
    (nextTitle: string) => renameThreadAsync(threadId, nextTitle),
    [renameThreadAsync, threadId],
  );
  const {
    editor,
    isEditing,
    startEditing,
    startEditingFromDoubleClick,
    startEditingFromMenu,
    onCloseAutoFocus,
  } = useSidebarRename({
    kind: "thread",
    id: threadId,
    name: threadTitle,
    label: "Thread name",
    onSave: handleRename,
  });
  const [desktopInfo] = useState(getBbDesktopInfo);
  const dimsInactiveSplits = useAtomValue(dimInactiveSplitsAtom);
  const panelShortcut = useAppCommandShortcut("panel.toggle");
  const usesDesktopChrome = shouldUseMacosDesktopChrome(desktopInfo);
  const isSidebarFramed = useIsSidebarFramed();
  const headerRef = useRef<HTMLElement>(null!);
  const [measuredPaneWidth, setMeasuredPaneWidth] = useState(0);
  const {
    beginPaneDrag,
    isFocused,
    isTopRow,
    ownsWindowTopLeft,
    reservesWindowPanelToggle,
    secondaryPanelHost,
  } = usePaneContext();
  useAppCommandHandler("thread.rename", () => {
    if (!isFocused) return false;
    startEditing();
    return true;
  });
  const isWindowPanelOpen =
    useContext(SecondaryPanelHostLayoutContext)?.isOpen === true;
  const isSplitPaneHeader = beginPaneDrag !== undefined;
  const usesResponsiveActionOverflow =
    (isSplitPaneHeader || isCompactViewport) &&
    measuredPaneWidth > 0 &&
    measuredPaneWidth < NARROW_SPLIT_HEADER_MAX_WIDTH;
  const usesCompactAgentDrawer =
    isCompactViewport ||
    (measuredPaneWidth > 0 &&
      measuredPaneWidth < NARROW_SPLIT_HEADER_MAX_WIDTH);
  useLayoutEffect(() => {
    const header = headerRef.current;
    const pane = header.closest<HTMLElement>("[data-split-pane-id]");
    const measuredElement = isSplitPaneHeader ? (pane ?? header) : header;
    const read = () => measuredElement.getBoundingClientRect().width;
    const write = (width: number) => setMeasuredPaneWidth(width);
    write(read());
    return observeSharedResize(measuredElement, { read, write });
  }, [isSplitPaneHeader]);
  const handleTitlePointerDown = (event: ReactPointerEvent) => {
    if (
      isEditing ||
      !beginPaneDrag ||
      event.button !== 0 ||
      isInteractiveTitleTarget(event)
    ) {
      return;
    }
    beginPaneDrag(event, threadTitle);
  };
  const handleTitleDoubleClick = () => {
    if (!isEditing && pluginTitleSlot === null) startEditingFromDoubleClick();
  };
  const coreTitle = <ThreadTitle title={threadTitle} />;
  const TitleElement = pluginTitleSlot === null || isEditing ? "p" : "div";
  const [searchFits, setSearchFits] = useState<boolean | null>(null);
  const searchInMenu =
    actionsMenu !== null &&
    ((measuredPaneWidth > 0 && measuredPaneWidth < 400) ||
      searchFits === false);
  useLayoutEffect(() => {
    if (!hasNativeTerminal) return;
    const header = headerRef.current;
    const title = header.querySelector(
      "[data-thread-detail-header-title]",
    )?.parentElement;
    const titleWidth = title?.getBoundingClientRect().width ?? 0;
    if (titleWidth <= 0) return;
    const searchWidth =
      header
        .querySelector("[data-terminal-search-trigger]")
        ?.getBoundingClientRect().width ?? 0;
    const available = titleWidth + (searchWidth > 0 ? searchWidth + 4 : 0);
    setSearchFits(available >= 120 + 44 + 4);
  }, [hasNativeTerminal, measuredPaneWidth, searchInMenu]);
  const searchTerminal = () => {
    const pane =
      headerRef.current.closest("[data-split-pane-id]") ??
      headerRef.current.parentElement;
    commandRunner.dispatch(
      "terminal.find",
      pane?.querySelector("[data-terminal-renderer]") ?? null,
    );
  };
  const rightPanelIconName = RIGHT_PANEL_TOGGLE_ICON_NAME;
  const mountRightPanelToggle = secondaryPanelHost === null;
  const showRightPanelToggle =
    mountRightPanelToggle && (!isSecondaryPanelOpen || isCompactViewport);
  const rightPanelLabel =
    isSecondaryPanelOpen && showRightPanelToggle
      ? "Hide right panel"
      : "Show right panel";

  const center = (
    <>
      <div
        data-pane-header-focus-tab={
          isSplitPaneHeader && isFocused ? "" : undefined
        }
        className={cn(
          "@container/thread-header relative flex min-w-0 flex-1 items-center gap-2",
          isSplitPaneHeader && "-my-1 -ml-2 rounded-md px-2 py-1",
          isSplitPaneHeader && isFocused && CONTEXT_SELECTION_SURFACE_CLASS,
        )}
      >
        {(needsInput || checkTerminal) && !hasNativeTerminal ? (
          <ThreadStatusGlyph
            indicator={needsInput ? "needs-input" : "check-terminal"}
            size="compact"
          />
        ) : null}
        {identityLeadingMark}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <TitleElement
            data-thread-detail-header-title=""
            className={cn(
              "relative min-w-0 max-w-full flex-1 truncate text-sm font-normal transition-colors",
              isEditing && "overflow-visible",
              isSplitPaneHeader &&
                !isFocused &&
                dimsInactiveSplits &&
                CONTEXT_INACTIVE_TEXT_CLASS,
              usesDesktopChrome && MACOS_WINDOW_NO_DRAG_CLASS,
              beginPaneDrag &&
                !isEditing &&
                "cursor-grab touch-none select-none",
            )}
            onDoubleClick={handleTitleDoubleClick}
            onPointerDown={beginPaneDrag ? handleTitlePointerDown : undefined}
          >
            {isEditing ? (
              editor
            ) : pluginTitle.kind === "loading" ? (
              <span aria-hidden className="invisible">
                {coreTitle}
              </span>
            ) : pluginTitleSlot === null ? (
              coreTitle
            ) : (
              <PluginThreadHeaderTitle
                slot={pluginTitleSlot}
                threadId={threadId}
                projectId={thread.projectId}
                environmentId={environmentId}
                fallback={coreTitle}
              />
            )}
          </TitleElement>
          {hasNativeTerminal ? (
            <div
              ref={nativeActivityTargetRef}
              className="h-4 shrink-0 empty:hidden max-[375px]:[&_[role=status]>span:last-child]:sr-only"
            />
          ) : (
            <ThreadActivityLabel
              indicator={
                needsInput
                  ? "needs-input"
                  : checkTerminal
                    ? "check-terminal"
                    : activityIndicator
              }
            />
          )}
        </div>
        <ThreadUsageAndAgents
          compact={usesCompactAgentDrawer}
          compactSummary={!isCompactViewport}
          threadId={threadId}
        />
      </div>
      {actionsMenu == null ? null : (
        <span
          className={cn(
            "flex items-center",
            usesDesktopChrome && MACOS_WINDOW_NO_DRAG_CLASS,
          )}
        >
          <ThreadDetailHeaderActionsMenu
            actionsMenu={actionsMenu}
            args={{
              includeResponsiveActions: usesResponsiveActionOverflow,
              terminalSearchActions:
                hasNativeTerminal && searchInMenu
                  ? [
                      {
                        key: "terminal-search",
                        group: "terminal",
                        action: {
                          icon: "Search",
                          label: "Search terminal output",
                          run: searchTerminal,
                        },
                      },
                    ]
                  : [],
              headerActions,
              requestRename: startEditingFromMenu,
              onCloseAutoFocus,
            }}
          />
        </span>
      )}
    </>
  );

  const actions = (
    <>
      <div
        className="flex items-center gap-1"
        data-thread-header-workflow-actions=""
      >
        {hasNativeTerminal && !searchInMenu ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={HEADER_ICON_BUTTON_CLASS}
            data-compact-touch="header"
            data-terminal-search-trigger=""
            aria-label="Search terminal output"
            aria-keyshortcuts={findShortcut?.ariaKeyshortcuts}
            onClick={searchTerminal}
          >
            <Icon name="Search" className="size-4" />
          </Button>
        ) : null}
        {pluginActions}
        {!usesResponsiveActionOverflow && workspaceOpenButton ? (
          <span className="inline-flex" data-thread-header-responsive-action="">
            {workspaceOpenButton}
          </span>
        ) : null}
        {!usesResponsiveActionOverflow && primaryAction ? (
          <span className="inline-flex" data-thread-header-responsive-action="">
            {secondaryActions.length > 0 ? (
              <SplitButton
                className={THREAD_HEADER_ACTION_BUTTON_CLASS}
                primaryAction={{
                  disabled: primaryAction.action.disabled,
                  label: primaryAction.action.label,
                  variant: primaryAction.action.variant,
                  onSelect: () => void primaryAction.action.run(),
                  content: (
                    <HeaderActionButtonContent action={primaryAction.action} />
                  ),
                }}
                primaryTooltip={primaryAction.action.detail}
                secondaryActions={secondaryActions.map(({ key, action }) => ({
                  id: key,
                  disabled: action.disabled,
                  label: action.label,
                  variant: action.variant,
                  onSelect: () => void action.run(),
                  content: (
                    <>
                      <Icon name={action.icon} aria-hidden="true" />
                      <ThreadActionLabel action={action} />
                    </>
                  ),
                }))}
              />
            ) : (
              <HeaderActionTooltip detail={primaryAction.action.detail}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(
                    THREAD_HEADER_ACTION_BUTTON_CLASS,
                    primaryAction.action.variant === "destructive" &&
                      SPLIT_BUTTON_DESTRUCTIVE_CLASS,
                  )}
                  disabled={primaryAction.action.disabled}
                  onClick={() => void primaryAction.action.run()}
                >
                  <HeaderActionButtonContent action={primaryAction.action} />
                </Button>
              </HeaderActionTooltip>
            )}
          </span>
        ) : null}
      </div>
      <div
        className="ml-1 flex items-center gap-0.5"
        data-thread-header-pane-actions=""
      >
        <PaneMaximizeButton />
        {onClosePane ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              HEADER_PANE_ACTION_ICON_BUTTON_CLASS,
              CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS,
            )}
            aria-label="Close pane"
            onClick={onClosePane}
          >
            <Icon name="CloseThreadPane" />
          </Button>
        ) : null}
        {contextCardButton}
        {mountRightPanelToggle ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              RIGHT_PANEL_TOGGLE_BUTTON_CLASS,
              "relative",
              usesDesktopChrome && MACOS_WINDOW_NO_DRAG_CLASS,
              isTopRow &&
                isSidebarFramed &&
                MACOS_TITLE_BAR_TRAILING_TOGGLE_CLASS,
              !showRightPanelToggle && "hidden",
            )}
            inert={!showRightPanelToggle}
            data-compact-touch="header"
            aria-label={
              panelShortcut
                ? `${rightPanelLabel} (${panelShortcut.label})`
                : rightPanelLabel
            }
            aria-keyshortcuts={panelShortcut?.ariaKeyshortcuts}
            aria-expanded={isSecondaryPanelOpen}
            onPointerEnter={preloadThreadSecondaryPanel}
            onFocus={preloadThreadSecondaryPanel}
            onPointerDown={preloadThreadSecondaryPanel}
            onClick={onToggleSecondaryPanel}
          >
            <Icon name={rightPanelIconName} />
            <AppCommandShortcutHint
              shortcut={panelShortcut}
              className={RIGHT_PANEL_TOGGLE_SHORTCUT_HINT_CLASS}
            />
          </Button>
        ) : null}
        {reservesWindowPanelToggle && !isWindowPanelOpen ? (
          <span
            aria-hidden
            className={cn(
              HEADER_ICON_BUTTON_CLASS,
              isTopRow &&
                isSidebarFramed &&
                MACOS_TITLE_BAR_TRAILING_TOGGLE_CLASS,
            )}
          />
        ) : null}
      </div>
    </>
  );

  return (
    <AppPageHeader
      headerRef={headerRef}
      center={center}
      centerClassName="flex-1"
      actions={actions}
      isWindowDragRegion={isTopRow}
      ownsWindowTopLeft={ownsWindowTopLeft}
      className={beginPaneDrag ? "z-[21]" : undefined}
    />
  );
}
