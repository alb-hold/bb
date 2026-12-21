import { useMemo } from "react";
import { useAtomValue, useStore } from "jotai";
import { useNavigate } from "react-router-dom";
import { CORE_PLUGIN_ID } from "@bb/domain";
import {
  experimental_THREAD_ACTION_GROUPS as GROUPS,
  type PluginThreadActionRegistration,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk";
import { useIsCompactViewport } from "@bb/shared-ui/hooks/use-compact-viewport";
import coreThreadActions from "@/core-contributions/thread-actions";
import { collectCoreContributionSlots } from "@/lib/core-contributions";
import type { PluginThreadActionSlot } from "@/lib/plugin-slots";
import { useRouteState } from "@/hooks/useRouteState";
import { appToast } from "@/components/ui/app-toast";
import { showMutationErrorToast } from "@/lib/mutation-errors";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { getThreadLocationPath } from "@/lib/route-paths";
import {
  countPanes,
  findPaneByThread,
  isAtPaneLimit,
  listPanes,
  PANE_LIMIT_DESCRIPTION,
  PANE_LIMIT_TITLE,
  type SplitLayout,
  type SplitSide,
} from "@/lib/split-layout";
import { splitLayoutAtom } from "@/lib/split-layout/atoms";
import { notifyPaneLimit } from "@/lib/split-layout/notifyPaneLimit";
import { openThread } from "@/lib/split-layout/openThread";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import {
  nativeTerminalModeItem,
  useNativeTerminalModeData,
} from "./native-terminal-mode-action";

function coreThreadActionSlot<Data>(
  registration: PluginThreadActionRegistration<Data>,
): PluginThreadActionSlot {
  return {
    ...(registration as PluginThreadActionRegistration<unknown>),
    pluginId: CORE_PLUGIN_ID,
    generation: 0,
  };
}

export function getThreadUrl(thread: PluginThreadActionTarget): string {
  return new URL(
    getThreadLocationPath({ projectId: thread.projectId, threadId: thread.id }),
    window.location.origin,
  ).toString();
}

interface SplitAvailability {
  available: boolean;
  focusedThreadId: string | null;
  otherPaneThreadIds: ReadonlySet<string>;
  layout: SplitLayout | null;
  openInSplit: (thread: PluginThreadActionTarget, side: SplitSide) => void;
}

function splitBlockedByPaneLimit(
  layout: SplitLayout | null,
  thread: PluginThreadActionTarget,
): boolean {
  return (
    isAtPaneLimit(layout) &&
    (layout === null ||
      findPaneByThread(layout.root, thread.projectId, thread.id) === null)
  );
}

const SPLIT_SIDE_CHOICES: readonly { id: SplitSide; label: string }[] = [
  { id: "top", label: "Open above" },
  { id: "bottom", label: "Open below" },
];

function useSplitAvailability(): SplitAvailability {
  const isCompact = useIsCompactViewport();
  const layout = useAtomValue(splitLayoutAtom);
  const store = useStore();
  const routeNavigate = useRouteNavigate();
  const { threadId } = useRouteState();
  const panes =
    layout !== null && countPanes(layout.root) > 1
      ? listPanes(layout.root)
      : [];
  const focusedPane = panes.find(
    (pane) => pane.paneId === layout?.focusedPaneId,
  );
  const focusedThreadId =
    panes.length === 0
      ? (threadId ?? null)
      : focusedPane?.content.kind === "thread"
        ? focusedPane.content.threadId
        : null;
  const otherPaneThreadIdsKey = panes
    .flatMap((pane) =>
      pane !== focusedPane && pane.content.kind === "thread"
        ? [pane.content.threadId]
        : [],
    )
    .join("\n");
  return useMemo(
    () => ({
      available: !isCompact,
      focusedThreadId,
      otherPaneThreadIds: new Set(
        otherPaneThreadIdsKey === "" ? [] : otherPaneThreadIdsKey.split("\n"),
      ),
      layout,
      openInSplit: (thread: PluginThreadActionTarget, side: SplitSide) =>
        notifyPaneLimit(
          openThread({
            navigate: routeNavigate,
            projectId: thread.projectId,
            threadId: thread.id,
            split: {
              zone: side,
              store,
              isCompact,
            },
          }),
        ),
    }),
    [
      focusedThreadId,
      isCompact,
      layout,
      otherPaneThreadIdsKey,
      routeNavigate,
      store,
    ],
  );
}

interface ProjectMoveData {
  projects: readonly { id: string; name: string }[];
  viewedThreadId: string | null;
  showMovedThread: (threadId: string, projectId: string) => void;
}

function useProjectMoveData(): ProjectMoveData {
  const { data: navigation } = useSidebarNavigation({ includePreview: true });
  const projects =
    navigation === undefined
      ? []
      : [...navigation.projects, navigation.personalProject];
  const { threadId } = useRouteState();
  const navigate = useNavigate();
  const projectsKey = JSON.stringify(
    projects.map((project) => [project.id, project.name]),
  );
  return useMemo(
    () => ({
      projects: (JSON.parse(projectsKey) as [string, string][]).map(
        ([id, name]) => ({ id, name }),
      ),
      viewedThreadId: threadId ?? null,
      showMovedThread: (movedThreadId: string, projectId: string) =>
        navigate(
          getThreadLocationPath({ projectId, threadId: movedThreadId }),
          {
            replace: true,
          },
        ),
    }),
    [navigate, projectsKey, threadId],
  );
}

const splitAction = coreThreadActionSlot({
  id: "split",
  group: GROUPS.open,
  order: 10,
  title: "Open beside",
  icon: "Columns2",
  useData: useSplitAvailability,
  item: ({ thread, data }) => {
    if (!data.available || data.focusedThreadId === thread.id) return null;
    if (splitBlockedByPaneLimit(data.layout, thread)) {
      return {
        label: "Open beside",
        detail: `${PANE_LIMIT_TITLE}. ${PANE_LIMIT_DESCRIPTION}`,
        icon: "Columns2",
        disabled: true,
        run: () => undefined,
      };
    }
    return {
      label: data.otherPaneThreadIds.has(thread.id)
        ? "Focus split"
        : "Open beside",
      icon: "Columns2",
      run: () => data.openInSplit(thread, "right"),
    };
  },
});

const splitVerticalAction = coreThreadActionSlot({
  id: "splitVertical",
  group: GROUPS.open,
  title: "Open above or below",
  icon: "Rows2",
  useData: useSplitAvailability,
  item: ({ thread, data }) =>
    !data.available ||
    data.focusedThreadId === thread.id ||
    data.otherPaneThreadIds.has(thread.id) ||
    splitBlockedByPaneLimit(data.layout, thread)
      ? null
      : {
          label: "Open above or below",
          icon: "Rows2",
          choices: {
            items: SPLIT_SIDE_CHOICES.map((choice) => ({
              id: choice.id,
              label: choice.label,
              icon: choice.id === "top" ? "ArrowUp" : "ArrowDown",
            })),
          },
          run: ({ value }) => {
            const side = SPLIT_SIDE_CHOICES.find(
              (choice) => choice.id === value,
            )?.id;
            if (side !== undefined) data.openInSplit(thread, side);
          },
        },
});

const nativeTerminalModeAction = coreThreadActionSlot({
  id: "nativeTerminalMode",
  group: GROUPS.open,
  title: "Open in terminal / Back to chat",
  icon: "Terminal",
  useData: useNativeTerminalModeData,
  item: nativeTerminalModeItem,
});

const moveToProjectAction = coreThreadActionSlot({
  id: "moveToProject",
  group: GROUPS.organize,
  order: 55,
  title: "Move to project",
  icon: "FolderOpen",
  useData: useProjectMoveData,
  item: ({ thread, data, sdk }) => {
    if (data.projects.length < 2) return null;
    return {
      label: "Move to project",
      icon: "FolderOpen",
      choices: {
        heading: "Move to project",
        items: data.projects.map((project) => ({
          id: project.id,
          label: project.name,
          selected: project.id === thread.projectId,
          disabled: project.id === thread.projectId,
        })),
      },
      run: async ({ value }) => {
        if (value === undefined || value === thread.projectId) return;
        try {
          await sdk.threads.experimental_moveToProject({
            threadId: thread.id,
            projectId: value,
          });
          appToast.success("Thread moved to project");
          if (data.viewedThreadId === thread.id) {
            data.showMovedThread(thread.id, value);
          }
        } catch (error) {
          showMutationErrorToast({
            error,
            fallbackMessage: "Thread could not be moved.",
          });
        }
      },
    };
  },
});

const baseCoreThreadActions = collectCoreContributionSlots(
  coreThreadActions,
  "threadActions",
);

export const CORE_THREAD_ACTIONS: readonly PluginThreadActionSlot[] = [
  ...baseCoreThreadActions.flatMap((action) =>
    action.id === "split"
      ? [splitAction, splitVerticalAction, nativeTerminalModeAction]
      : [action],
  ),
  moveToProjectAction,
];
