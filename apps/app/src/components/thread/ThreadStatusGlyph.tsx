import {
  getThreadListIndicatorLabel,
  type ThreadListIndicatorKind,
} from "@bb/client-core";
import { ActivityMotion } from "@bb/shared-ui/activity-motion";
import { Icon, type IconName } from "@bb/shared-ui/icon";
import { cn } from "@bb/shared-ui/lib/utils";
import type {
  PluginComposerThreadRowStatus,
  PluginSidebarThreadIndicator,
  PluginThreadStatusGlyphProps,
} from "@get-bb/plugin-sdk";
import {
  threadIndicatorLabel,
} from "@get-bb/plugin-sdk/internal/thread-status";
import { pluginIconName } from "@/components/plugin/PluginIcon";
import {
  SIDEBAR_STATUS_ICON_CLASS,
  SIDEBAR_SUCCESS_STATUS_COLOR_CLASS,
  SIDEBAR_SUCCESS_STATUS_DOT_CLASS,
  SIDEBAR_WORKING_STATUS_COLOR_CLASS,
} from "@bb/shared-ui/sidebar-row-classes";

const WORKING_ACTIVITY_ICONS = {
  goal: "Target",
  workflow: "Workflow",
  "background-agent": "UserRoundPlus",
  "background-command": "Terminal",
  "plan-mode": "ListTodo",
} satisfies Partial<Record<PluginSidebarThreadIndicator, IconName>>;

const WAITING_ICONS = {
  "waiting-for-input": "CircleQuestion",
  "queued-waiting": "Clock",
} satisfies Partial<Record<PluginSidebarThreadIndicator, IconName>>;

function ThreadDraftIndicator({
  hideIdleLabel = false,
  size,
}: {
  hideIdleLabel?: boolean;
  size: "default" | "compact";
}) {
  const label = threadIndicatorLabel("draft");
  return (
    <Icon
      name="Edit"
      className={cn(
        "pointer-events-none shrink-0",
        size === "compact" ? "size-3.5" : SIDEBAR_STATUS_ICON_CLASS,
        "text-muted-foreground",
      )}
      {...(hideIdleLabel
        ? { "aria-hidden": true }
        : { "aria-label": label ?? undefined })}
    />
  );
}

function PluginThreadRowStatusIndicator({
  status,
  size,
}: {
  status: PluginComposerThreadRowStatus;
  size: "default" | "compact";
}) {
  const iconSizeClass =
    size === "compact" ? "size-3.5" : SIDEBAR_STATUS_ICON_CLASS;
  if (status.tone === "running") {
    return (
      <ActivityMotion
        motion="pulse"
        className={cn(
          "inline-flex items-center justify-center",
          iconSizeClass,
          "text-success",
        )}
      >
        <ActivityMotion
          motion="shine"
          icon={pluginIconName(status.icon)}
          className="pointer-events-none"
          iconClassName={cn("pointer-events-none shrink-0", iconSizeClass)}
          aria-label={status.label}
        />
      </ActivityMotion>
    );
  }

  return (
    <Icon
      name={pluginIconName(status.icon)}
      className={cn(
        "pointer-events-none shrink-0",
        iconSizeClass,
        status.tone === "success"
          ? SIDEBAR_SUCCESS_STATUS_COLOR_CLASS
          : status.tone === "error"
            ? "text-destructive"
            : "text-muted-foreground",
      )}
      aria-label={status.label}
    />
  );
}

interface ThreadStatusResolution {
  accessibleLabel: string | null;
  indicatorKind: ThreadListIndicatorKind | "archived";
  rowStatusIsVisible: boolean;
}

export function resolveThreadStatus(
  indicator: ThreadListIndicatorKind,
  rowStatus: PluginComposerThreadRowStatus | null = null,
  archived = false,
  queuedFailedCount = 0,
): ThreadStatusResolution {
  const indicatorKind = archived ? "archived" : indicator;
  const rowStatusIsVisible =
    !archived &&
    rowStatus !== null &&
    indicatorKind !== "working" &&
    indicatorKind !== "runtime" &&
    indicatorKind !== "unread-error" &&
    indicatorKind !== "waiting-for-input" &&
    indicatorKind !== "needs-input" &&
    indicatorKind !== "check-terminal";

  return {
    accessibleLabel: rowStatusIsVisible
      ? rowStatus.label
      : indicatorKind === "archived"
        ? "Archived thread"
        : getThreadListIndicatorLabel(indicatorKind, queuedFailedCount),
    indicatorKind,
    rowStatusIsVisible,
  };
}

export function ThreadStatusGlyph({
  indicator,
  archived = false,
  rowStatus = null,
  hideIdleDraftLabel = false,
  hideAccessibleLabel = false,
  experimental_queuedFailedCount: queuedFailedCount = 0,
  size = "default",
}: PluginThreadStatusGlyphProps) {
  const iconSizeClass =
    size === "compact" ? "size-3.5" : SIDEBAR_STATUS_ICON_CLASS;
  const { indicatorKind: kind, rowStatusIsVisible } = resolveThreadStatus(
    indicator,
    rowStatus,
    archived,
    queuedFailedCount,
  );

  if (rowStatusIsVisible && rowStatus) {
    return <PluginThreadRowStatusIndicator status={rowStatus} size={size} />;
  }

  const statusLabel = hideAccessibleLabel
    ? undefined
    : (getThreadListIndicatorLabel(kind === "archived" ? "none" : kind) ??
      undefined);

  switch (kind) {
    case "check-terminal":
    case "needs-input":
      return (
        <Icon
          name={kind === "check-terminal" ? "BellDot" : "CircleQuestion"}
          className={cn(
            kind === "needs-input" ? "text-destructive-text" : "text-attention",
            iconSizeClass,
          )}
          aria-label={statusLabel}
          aria-hidden={hideAccessibleLabel}
        />
      );
    case "working":
    case "working-draft":
      return (
        <Icon
          name="Loading"
          className={cn(
            "animate-spin motion-reduce:animate-none",
            SIDEBAR_WORKING_STATUS_COLOR_CLASS,
            iconSizeClass,
          )}
          aria-label={statusLabel}
          aria-hidden={hideAccessibleLabel}
        />
      );
    case "woke":
      return (
        <Icon
          name="AlarmClock"
          className={cn("text-warning", iconSizeClass)}
          aria-label={statusLabel}
          aria-hidden={hideAccessibleLabel}
        />
      );
    case "done-unread":
      return (
        <span title={statusLabel} className="inline-flex">
        <Icon
          name="Check"
          className={cn(SIDEBAR_SUCCESS_STATUS_COLOR_CLASS, iconSizeClass)}
          aria-label={statusLabel}
          aria-hidden={hideAccessibleLabel}
        />
        </span>
      );
    case "archived":
      return (
        <Icon
          name="Archive"
          className={iconSizeClass}
          aria-label="Archived thread"
        />
      );
    case "unread-error":
      return (
        <Icon
          name="CircleX"
          className={cn("text-destructive", iconSizeClass)}
          aria-label={threadIndicatorLabel(indicator) ?? undefined}
        />
      );
    case "queued-failed":
      return (
        <Icon
          name="Mail"
          className={cn("text-warning", iconSizeClass)}
          aria-label={
            getThreadListIndicatorLabel(kind, queuedFailedCount) ?? undefined
          }
        />
      );
    case "waiting-for-input":
    case "queued-waiting":
      return (
        <Icon
          name={WAITING_ICONS[kind]}
          className={cn("text-muted-foreground/75", iconSizeClass)}
          aria-label={threadIndicatorLabel(indicator) ?? undefined}
        />
      );
    case "activity-unreported":
      return (
        <Icon
          name="Minus"
          className={cn("text-muted-foreground/75", iconSizeClass)}
          aria-label={getThreadListIndicatorLabel(kind) ?? undefined}
        />
      );
    case "workflow":
    case "background-agent":
    case "background-command":
    case "goal":
    case "plan-mode":
      return (
        <ActivityMotion
          motion="shine"
          icon={WORKING_ACTIVITY_ICONS[kind]}
          iconClassName={cn(SIDEBAR_WORKING_STATUS_COLOR_CLASS, iconSizeClass)}
          aria-label={threadIndicatorLabel(indicator) ?? undefined}
        />
      );
    case "runtime":
      return (
        <ActivityMotion
          motion="spin"
          icon="Loading"
          iconClassName={cn(SIDEBAR_WORKING_STATUS_COLOR_CLASS, iconSizeClass)}
          aria-label={threadIndicatorLabel(indicator) ?? undefined}
        />
      );
    case "draft":
      return (
        <ThreadDraftIndicator hideIdleLabel={hideIdleDraftLabel} size={size} />
      );
    case "unread-success":
      return (
        <span
          className={SIDEBAR_SUCCESS_STATUS_DOT_CLASS}
          aria-label={threadIndicatorLabel(indicator) ?? undefined}
        />
      );
    case "none":
      return null;
  }
}
