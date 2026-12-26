import {
  childThreadOutcomeSchema,
  threadEventTurnStatusSchema,
} from "@bb/domain";
import type {
  PromptInput,
  SystemMessageSubject,
  ThreadEventTurnStatus,
  ChildThreadOutcome,
} from "@bb/domain";
import { z } from "zod";
import { resolveParentNotificationsChoice } from "@bb/domain/thread-parent-notifications-storage";
import {
  isNativeTerminalThread,
  getNativeTerminalThread,
  getThread,
  listActiveBackgroundTaskCountsByThreadIds,
} from "@bb/db";
import { renderTemplate } from "@bb/templates";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import {
  buildParentSystemInputFromTemplateSlot,
  buildParentSystemThreadMention,
  parentSystemThreadLabel,
  queueParentSystemMessage,
  type ParentSystemInputSegment,
  type ParentSystemMessageTaxonomy,
  type ParentSystemRenderedMention,
  type ParentSystemThreadMentionSource,
} from "./parent-system-messages.js";
import {
  childOutcomeSystemMessageKind,
  systemMessageKindForTemplate,
} from "./system-message-kind.js";
import { enqueueNativeParentNotice } from "./native-parent-notices.js";
import { postCoalescedSystemNotice } from "./coalesced-system-notices.js";
import { requestQueuedMessageDispatchAt } from "./queued-message-dispatch.js";
import { buildExecutionOptions } from "./thread-commands.js";
import {
  getLastThreadErrorMessage,
  getTurnFinalOutput,
} from "./thread-data.js";
import { sliceUtf16Head } from "@bb/text-utils";

export type ChildThreadNotificationSource = ParentSystemThreadMentionSource;

export interface ChildThreadTurnNotificationBatchItem {
  activeWorkflowCount: number;
  childThread: ChildThreadNotificationSource;
  holdWhileParentIdle?: boolean;
  terminalOutput: string | null;
  turnStatus: ThreadEventTurnStatus;
  failureContext?: string;
  failureReason?: string;
  interruption?: ChildThreadOutcome["interruption"];
  retryScheduledAt?: number;
}

const childThreadTurnNotificationBatchItemSchema = z.object({
  activeWorkflowCount: z.number().int().nonnegative(),
  childThread: z.object({
    id: z.string(),
    projectId: z.string(),
    title: z.string().nullable(),
  }),
  holdWhileParentIdle: z.boolean().optional(),
  terminalOutput: z.string().nullable(),
  turnStatus: threadEventTurnStatusSchema,
  failureContext: z.string().optional(),
  failureReason: z.string().optional(),
  interruption: childThreadOutcomeSchema.shape.interruption,
  retryScheduledAt: z.number().optional(),
});
const childThreadTurnNotificationBatchSchema = z.array(
  childThreadTurnNotificationBatchItemSchema,
);

interface ChildThreadTurnNotificationBatch {
  items: ChildThreadTurnNotificationBatchItem[];
  timer: ReturnType<typeof setTimeout>;
}
const childThreadTurnNotificationBatches = new Map<
  string,
  ChildThreadTurnNotificationBatch
>();

interface ChildThreadTurnStatusBatchLine {
  item: ChildThreadTurnNotificationBatchItem;
  mention: ParentSystemRenderedMention;
}

interface RenderChildThreadTurnStatusBatchTextArgs {
  lines: ChildThreadTurnStatusBatchLine[];
}

interface FormatChildThreadTurnStatusLineArgs {
  line: ChildThreadTurnStatusBatchLine;
}

interface BuildChildThreadTurnStatusBatchInputArgs {
  items: ChildThreadTurnNotificationBatchItem[];
}

interface BuildChildThreadNeedsAttentionInputArgs {
  blockerSummary: string | null;
  childThread: ChildThreadNotificationSource;
}

interface QueueChildThreadTurnNotificationArgs {
  lastAssistantText?: string;
  childThread: ChildThreadNotificationSource;
  parentThreadId: string;
  turnStatus: ThreadEventTurnStatus;
  turnId: string | null;
  failureContext?: string;
  interruption?: ChildThreadOutcome["interruption"];
  retryScheduledAt?: number;
}

interface QueueChildThreadNeedsAttentionNotificationArgs {
  blockerSummary: string | null;
  childThread: ChildThreadNotificationSource;
  interaction?: { deliverAfter: number | null; id: string };
  parentThreadId: string;
}

const CHILD_THREAD_TURN_NOTIFICATION_BATCH_DELAY_MS = 2_000;
const CHILD_THREAD_TURN_NOTIFICATION_COALESCE_KEY = "child-outcomes";
const CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT =
  "__BB_CHILD_THREAD_OUTCOME_BATCH_UPDATES__";
const CHILD_THREAD_MENTION_SLOT = "__BB_CHILD_THREAD_MENTION__";
const CHILD_THREAD_TERMINAL_OUTPUT_EXCERPT_CHAR_LIMIT = 12_000;
const CHILD_THREAD_ERROR_DETAIL_CHAR_LIMIT = 500;
const CHILD_THREAD_FAILURE_REASON_CHAR_LIMIT = 1_000;
const CHILD_THREAD_INSPECTION_GUIDANCE =
  "Review the thread before deciding next steps.";
const CHILD_THREAD_NEEDS_ATTENTION_FALLBACK_SUMMARY =
  "It is blocked on a pending interaction.";
const CHILD_THREAD_RUNNING_WORKFLOW_GUIDANCE =
  "A workflow it started is still running, so this output is not its final result. The thread will report again when the workflow finishes.";
const CHILD_THREAD_BATCH_RUNNING_WORKFLOW_GUIDANCE =
  "Threads with a workflow still running have not finished; they will report again when their workflow does.";

function childThreadTurnStatusLabel(
  item: ChildThreadTurnNotificationBatchItem,
): string {
  if (item.failureContext) return item.failureContext;
  if (item.retryScheduledAt !== undefined) {
    return `failed; an automatic retry is scheduled for ${new Date(item.retryScheduledAt).toISOString()}`;
  }
  const { turnStatus } = item;
  switch (turnStatus) {
    case "completed":
      return "completed";
    case "failed":
      return item.failureReason ? `failed: ${item.failureReason}` : "failed";
    case "interrupted":
      return `was interrupted${childThreadInterruptionCauseText(item.interruption)}`;
    default: {
      const exhaustiveCheck: never = turnStatus;
      return exhaustiveCheck;
    }
  }
}

function childThreadInterruptionCauseText(
  interruption: ChildThreadOutcome["interruption"],
): string {
  if (!interruption) return "";
  if (interruption.cause === "host-connection-lost")
    return " because its host connection was lost";
  switch (interruption.reason) {
    case "host-daemon-restarted":
      return " because its host daemon restarted";
    case "host-removed":
      return " because its host was removed";
    case "provider-turn-idle":
      return " because its provider turn went idle";
    case "server-restarted":
      return " because the bb server restarted";
    case "manual-stop":
      return "";
  }
}

function childThreadOutputTruncationMarker(args: {
  omittedLength: number;
  threadId: string;
}): string {
  const count = args.omittedLength.toLocaleString("en-US");
  const unit = args.omittedLength === 1 ? "character" : "characters";
  return `\n\n[... output truncated: ${count} more ${unit}. The whole report: \`bb thread output ${args.threadId}\`, or \`threads.output\` in the SDK ...]`;
}

function truncateChildThreadOutput(args: {
  limit: number;
  text: string;
  threadId: string;
}): string {
  const { limit, text, threadId } = args;
  if (text.length <= limit) {
    return text;
  }

  const longestMarkerLength = childThreadOutputTruncationMarker({
    omittedLength: text.length,
    threadId,
  }).length;
  const retained = sliceUtf16Head(
    text,
    Math.max(0, limit - longestMarkerLength),
  ).trimEnd();
  const marker = childThreadOutputTruncationMarker({
    omittedLength: text.length - retained.length,
    threadId,
  });
  return retained === "" ? marker.trimStart() : `${retained}${marker}`;
}

function formatChildThreadCompletionOutputExcerpt(args: {
  output: string | null;
  threadId: string;
}): string {
  const trimmedOutput = args.output?.trim();
  if (!trimmedOutput) {
    return "No final output was recorded.";
  }
  return truncateChildThreadOutput({
    limit: CHILD_THREAD_TERMINAL_OUTPUT_EXCERPT_CHAR_LIMIT,
    text: trimmedOutput,
    threadId: args.threadId,
  });
}

function formatChildThreadNeedsAttentionSummary(
  summary: string | null,
): string {
  const trimmedSummary = summary?.trim();
  if (!trimmedSummary) {
    return CHILD_THREAD_NEEDS_ATTENTION_FALLBACK_SUMMARY;
  }
  return trimmedSummary;
}

function formatChildThreadRunningWorkflowClause(count: number): string {
  if (count < 1) {
    return "";
  }
  return count === 1
    ? ", with 1 workflow still running"
    : `, with ${count} workflows still running`;
}

function buildSingleChildThreadTurnStatusSegments(
  args: FormatChildThreadTurnStatusLineArgs,
): ParentSystemInputSegment[] {
  const { line } = args;
  switch (line.item.turnStatus) {
    case "completed": {
      const workflowClause = formatChildThreadRunningWorkflowClause(
        line.item.activeWorkflowCount,
      );
      const workflowGuidance =
        workflowClause === ""
          ? ""
          : `\n\n${CHILD_THREAD_RUNNING_WORKFLOW_GUIDANCE}`;
      return [
        { kind: "mention", mention: line.mention },
        {
          kind: "text",
          text: ` completed${workflowClause}:\n\n${formatChildThreadCompletionOutputExcerpt({ output: line.item.terminalOutput, threadId: line.item.childThread.id })}${workflowGuidance}`,
        },
      ];
    }
    case "failed":
      if (line.item.retryScheduledAt !== undefined) {
        return [
          { kind: "mention", mention: line.mention },
          {
            kind: "text",
            text: ` failed; an automatic retry is scheduled for ${new Date(line.item.retryScheduledAt).toISOString()}.`,
          },
        ];
      }
      return [
        { kind: "mention", mention: line.mention },
        {
          kind: "text",
          text: ` ${childThreadTurnStatusLabel(line.item)}.\n\n${CHILD_THREAD_INSPECTION_GUIDANCE}`,
        },
      ];
    case "interrupted":
      return [
        { kind: "mention", mention: line.mention },
        {
          kind: "text",
          text: ` ${childThreadTurnStatusLabel(line.item)}.\n\n${CHILD_THREAD_INSPECTION_GUIDANCE}`,
        },
      ];
    default: {
      const exhaustiveCheck: never = line.item.turnStatus;
      return exhaustiveCheck;
    }
  }
}

function buildChildThreadBatchStatusLineSegments(
  args: FormatChildThreadTurnStatusLineArgs,
): ParentSystemInputSegment[] {
  const { line } = args;
  const workflowClause = formatChildThreadRunningWorkflowClause(
    line.item.activeWorkflowCount,
  );
  return [
    { kind: "mention", mention: line.mention },
    {
      kind: "text",
      text: ` ${childThreadTurnStatusLabel(line.item)}${workflowClause}.${line.item.turnStatus === "completed" && line.item.terminalOutput ? `\n${formatChildThreadCompletionOutputExcerpt({ output: line.item.terminalOutput, threadId: line.item.childThread.id })}` : ""}`,
    },
  ];
}

function completionExcerpt(text: string): string | null {
  const excerpt = text
    .split("\n")
    .map((row) => row.trim().slice(0, 240))
    .filter(Boolean)
    .slice(-6)
    .join("\n");
  return excerpt || null;
}

export function nativeCompletionScreenExcerpt(rows: string[]): string | null {
  const lines = rows.map((row) => row.trim());
  const rule = (line: string) => /^[─━═╌╍\-_=]{3,}$/u.test(line);
  const prompt = (line: string) => /^[❯›>❱](?:\s|$)/u.test(line);
  let end = lines.length;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^Resume .*session.*:/iu.test(lines[index] ?? "")) {
      end = index;
      break;
    }
  }
  if (end === lines.length) {
    for (let index = end - 1; index >= 0; index -= 1) {
      if (prompt(lines[index] ?? "")) {
        end = index;
        break;
      }
    }
  }
  while (end > 0) {
    const line = lines[end - 1] ?? "";
    if (
      !line ||
      rule(line) ||
      prompt(line) ||
      /[│]|^Resume .*session.*:|^[✻✽✶·].*(?:done|tokens|\d+s)|^.*(?:shift\+tab|ctrl\+|paste again to expand)/iu.test(
        line,
      )
    ) {
      end -= 1;
    } else break;
  }
  let start = end;
  while (start > 0 && lines[start - 1]) start -= 1;
  return completionExcerpt(lines.slice(start, end).join("\n"));
}

async function getChildThreadCompletionOutput(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): Promise<string | null> {
  if (args.turnStatus !== "completed") {
    return null;
  }
  const native = getNativeTerminalThread(deps.db, args.childThread.id);
  if (native === null)
    return args.turnId === null
      ? null
      : getTurnFinalOutput(deps.db, {
          threadId: args.childThread.id,
          turnId: args.turnId,
        });
  if (args.lastAssistantText) {
    const reply = completionExcerpt(args.lastAssistantText);
    if (reply !== null) return reply;
  }
  if (native.terminalSessionId !== null) {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const screen = await Promise.race([
        deps.terminalSessions.readTerminalScreen({
          terminalId: native.terminalSessionId,
          query: { threadId: args.childThread.id },
        }),
        new Promise<null>((resolve) => {
          deadline = setTimeout(() => resolve(null), 1_000);
        }),
      ]);
      const excerpt =
        screen === null ? null : nativeCompletionScreenExcerpt(screen.rows);
      if (excerpt && excerpt.length > 0) return excerpt;
    } catch (error) {
      deps.logger.debug(
        { err: error, threadId: args.childThread.id },
        "Native child completion screen was unavailable",
      );
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
    }
  }
  return `${args.childThread.title ?? "Child thread"} turn ended.`;
}

function getChildThreadFailureReason(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): string | null {
  if (args.turnStatus !== "failed" || args.failureContext !== undefined) {
    return null;
  }
  const message = getLastThreadErrorMessage(
    deps.db,
    args.childThread.id,
  )?.trim();
  if (!message) {
    return null;
  }
  return message.length <= CHILD_THREAD_FAILURE_REASON_CHAR_LIMIT
    ? message
    : `${sliceUtf16Head(message, CHILD_THREAD_FAILURE_REASON_CHAR_LIMIT).trimEnd()}…`;
}

function getChildThreadActiveWorkflowCount(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): number {
  const [activity] = listActiveBackgroundTaskCountsByThreadIds(deps.db, {
    threadIds: [args.childThread.id],
  });
  return activity?.activeWorkflowCount ?? 0;
}

function buildChildThreadTurnStatusBatchSegments(
  args: RenderChildThreadTurnStatusBatchTextArgs,
): ParentSystemInputSegment[] {
  if (args.lines.length === 1 && args.lines[0]) {
    return buildSingleChildThreadTurnStatusSegments({
      line: args.lines[0],
    });
  }

  const segments: ParentSystemInputSegment[] = [];
  segments.push({ kind: "text", text: "Child thread updates:" });
  args.lines.forEach((line, index) => {
    segments.push({ kind: "text", text: index === 0 ? "\n\n- " : "\n- " });
    segments.push(...buildChildThreadBatchStatusLineSegments({ line }));
  });
  if (args.lines.some((line) => line.item.activeWorkflowCount > 0)) {
    segments.push({
      kind: "text",
      text: `\n\n${CHILD_THREAD_BATCH_RUNNING_WORKFLOW_GUIDANCE}`,
    });
  }
  return segments;
}

function buildChildThreadTurnStatusBatchLines(
  args: BuildChildThreadTurnStatusBatchInputArgs,
): ChildThreadTurnStatusBatchLine[] {
  return args.items.map((item) => ({
    item,
    mention: buildParentSystemThreadMention({
      thread: item.childThread,
    }),
  }));
}

function childThreadSubject(
  thread: ChildThreadNotificationSource,
): SystemMessageSubject {
  return {
    kind: "thread",
    threadId: thread.id,
    threadName: parentSystemThreadLabel(thread),
  };
}

function childThreadTurnStatusBatchTaxonomy(
  items: ChildThreadTurnNotificationBatchItem[],
): ParentSystemMessageTaxonomy {
  const outcomes: ChildThreadOutcome[] = items.map((item) => ({
    threadId: item.childThread.id,
    status: item.turnStatus,
    ...(item.interruption ? { interruption: item.interruption } : {}),
  }));
  const single = items.length === 1 ? items[0] : undefined;
  if (single) {
    return {
      systemMessageKind: childOutcomeSystemMessageKind(single.turnStatus),
      systemMessageSubject: {
        kind: "thread",
        threadId: single.childThread.id,
        threadName: parentSystemThreadLabel(single.childThread),
        outcomes,
      },
    };
  }
  return {
    systemMessageKind: "child-outcome-batch",
    systemMessageSubject: {
      kind: "thread-batch",
      count: items.length,
      outcomes,
    },
  };
}

export function buildChildThreadTurnStatusBatchInput(
  args: BuildChildThreadTurnStatusBatchInputArgs,
): PromptInput[] {
  const lines = buildChildThreadTurnStatusBatchLines(args);
  const renderedText = renderTemplate("systemMessageChildThreadOutcomeBatch", {
    updates: CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT,
  });
  return buildParentSystemInputFromTemplateSlot({
    renderedText,
    slot: CHILD_THREAD_OUTCOME_BATCH_UPDATES_SLOT,
    segments: buildChildThreadTurnStatusBatchSegments({ lines }),
  });
}

export function buildChildThreadNeedsAttentionInput(
  args: BuildChildThreadNeedsAttentionInputArgs,
): PromptInput[] {
  const mention = buildParentSystemThreadMention({
    thread: args.childThread,
  });
  const renderedText = renderTemplate(
    "systemMessageChildThreadNeedsAttention",
    {
      blockerSummary: formatChildThreadNeedsAttentionSummary(
        args.blockerSummary,
      ),
      threadMention: CHILD_THREAD_MENTION_SLOT,
    },
  );
  return buildParentSystemInputFromTemplateSlot({
    renderedText,
    slot: CHILD_THREAD_MENTION_SLOT,
    segments: [{ kind: "mention", mention }],
  });
}

function childThreadTurnNotificationLogMessage(
  turnStatus: ThreadEventTurnStatus,
): string {
  switch (turnStatus) {
    case "completed":
      return "Failed to queue parent completed-thread notification";
    case "failed":
      return "Failed to queue parent failed-thread notification";
    case "interrupted":
      return "Failed to queue parent interrupted-thread notification";
    default: {
      const exhaustiveCheck: never = turnStatus;
      return exhaustiveCheck;
    }
  }
}

function failedChildErrorDetail(
  deps: LoggedPendingInteractionWorkSessionDeps,
  items: readonly ChildThreadTurnNotificationBatchItem[],
): string | undefined {
  const lines = items.flatMap((item) => {
    if (item.turnStatus !== "failed" || item.retryScheduledAt !== undefined) {
      return [];
    }
    const message = getLastThreadErrorMessage(
      deps.db,
      item.childThread.id,
    )?.trim();
    if (!message) return [];
    const bounded =
      message.length > CHILD_THREAD_ERROR_DETAIL_CHAR_LIMIT
        ? `${message.slice(0, CHILD_THREAD_ERROR_DETAIL_CHAR_LIMIT).trimEnd()}...`
        : message;
    return [`- @thread:${item.childThread.id}: ${bounded}`];
  });
  return lines.length === 0 ? undefined : `Error details:\n${lines.join("\n")}`;
}

async function flushChildThreadTurnNotificationBatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
): Promise<void> {
  const batch = childThreadTurnNotificationBatches.get(parentThreadId);
  if (!batch) {
    return;
  }
  childThreadTurnNotificationBatches.delete(parentThreadId);

  try {
    const input = buildChildThreadTurnStatusBatchInput({
      items: batch.items,
    });
    const holdWhileIdle = batch.items.every(
      (item) => item.holdWhileParentIdle === true,
    );
    if (isNativeTerminalThread(deps.db, parentThreadId)) {
      const detail = failedChildErrorDetail(deps, batch.items);
      enqueueNativeParentNotice(deps, {
        holdWhileIdle,
        input,
        message: childThreadTurnStatusBatchTaxonomy(batch.items),
        parentThreadId,
        ...(detail === undefined ? {} : { detail }),
      });
      return;
    }
    await queueParentSystemMessage(deps, {
      input,
      parentThreadId,
      holdWhileIdle,
      ...childThreadTurnStatusBatchTaxonomy(batch.items),
    });
  } catch (error) {
    deps.logger.error(
      {
        err: error,
        parentThreadId,
        childThreads: batch.items.map((item) => ({
          childThreadId: item.childThread.id,
          turnStatus: item.turnStatus,
        })),
      },
      "Failed to queue batched parent turn notifications",
    );
  }
}

function scheduleChildThreadTurnNotificationBatchFlush(
  deps: LoggedPendingInteractionWorkSessionDeps,
  parentThreadId: string,
): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    void flushChildThreadTurnNotificationBatch(deps, parentThreadId);
  }, CHILD_THREAD_TURN_NOTIFICATION_BATCH_DELAY_MS);
}

function mergeChildThreadTurnNotificationItem(
  items: readonly ChildThreadTurnNotificationBatchItem[],
  item: ChildThreadTurnNotificationBatchItem,
): ChildThreadTurnNotificationBatchItem[] {
  const index = items.findIndex(
    (entry) =>
      entry.childThread.id === item.childThread.id &&
      entry.failureContext === item.failureContext,
  );
  if (index === -1) return [...items, item];
  const previous = items[index];
  const next =
    item.turnStatus === "interrupted" &&
    !item.interruption &&
    previous?.turnStatus === "interrupted" &&
    previous.interruption
      ? { ...item, interruption: previous.interruption }
      : item;
  return items.map((entry, itemIndex) => (itemIndex === index ? next : entry));
}

async function queueChildThreadTurnNotificationBatchItem(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): Promise<void> {
  const parentThread = getThread(deps.db, args.parentThreadId);
  if (
    !parentThread ||
    parentThread.archivedAt !== null ||
    parentThread.deletedAt !== null
  ) {
    return;
  }
  const failureReason = getChildThreadFailureReason(deps, args);
  const item: ChildThreadTurnNotificationBatchItem = {
    activeWorkflowCount: getChildThreadActiveWorkflowCount(deps, args),
    childThread: args.childThread,
    holdWhileParentIdle:
      args.turnStatus === "completed" &&
      resolveParentNotificationsChoice(
        getThread(deps.db, args.childThread.id) ?? {
          parentNotifications: "auto",
        },
      ) === "inbox",
    terminalOutput: await getChildThreadCompletionOutput(deps, args),
    turnStatus: args.turnStatus,
    ...(args.failureContext ? { failureContext: args.failureContext } : {}),
    ...(failureReason === null ? {} : { failureReason }),
    ...(args.interruption ? { interruption: args.interruption } : {}),
    ...(args.retryScheduledAt !== undefined
      ? { retryScheduledAt: args.retryScheduledAt }
      : {}),
  };
  if (
    !isNativeTerminalThread(deps.db, args.parentThreadId) &&
    item.holdWhileParentIdle !== true &&
    !childThreadTurnNotificationBatches.has(args.parentThreadId)
  ) {
    const execution = await buildExecutionOptions(
      deps,
      {},
      { threadId: parentThread.id },
    );
    const row = postCoalescedSystemNotice<
      ChildThreadTurnNotificationBatchItem[]
    >(deps, {
      coalesceKey: CHILD_THREAD_TURN_NOTIFICATION_COALESCE_KEY,
      execution,
      merge: (previous) => {
        const items = mergeChildThreadTurnNotificationItem(
          previous ?? [],
          item,
        );
        const taxonomy = childThreadTurnStatusBatchTaxonomy(items);
        return {
          input: buildChildThreadTurnStatusBatchInput({ items }),
          notice: {
            kind: taxonomy.systemMessageKind,
            subject: taxonomy.systemMessageSubject,
          },
          state: items,
        };
      },
      parseState: (stored) =>
        childThreadTurnNotificationBatchSchema.parse(JSON.parse(stored)),
      threadId: parentThread.id,
      windowMs: CHILD_THREAD_TURN_NOTIFICATION_BATCH_DELAY_MS,
    });
    if (row !== null && row.state === "scheduled" && row.sendAt !== null) {
      requestQueuedMessageDispatchAt(deps, row.sendAt);
    }
    return;
  }
  const existingBatch = childThreadTurnNotificationBatches.get(
    args.parentThreadId,
  );
  if (existingBatch) {
    const existingIndex = existingBatch.items.findIndex(
      (entry) =>
        entry.childThread.id === args.childThread.id &&
        entry.failureContext === args.failureContext,
    );
    if (existingIndex === -1) {
      existingBatch.items.push(item);
    } else {
      const previous = existingBatch.items[existingIndex];
      existingBatch.items[existingIndex] =
        item.turnStatus === "interrupted" &&
        !item.interruption &&
        previous?.turnStatus === "interrupted" &&
        previous.interruption
          ? { ...item, interruption: previous.interruption }
          : item;
    }
    clearTimeout(existingBatch.timer);
    existingBatch.timer = scheduleChildThreadTurnNotificationBatchFlush(
      deps,
      args.parentThreadId,
    );
    return;
  }

  childThreadTurnNotificationBatches.set(args.parentThreadId, {
    items: [item],
    timer: scheduleChildThreadTurnNotificationBatchFlush(
      deps,
      args.parentThreadId,
    ),
  });
}

export async function queueChildThreadTurnNotificationBestEffort(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadTurnNotificationArgs,
): Promise<void> {
  try {
    await queueChildThreadTurnNotificationBatchItem(deps, args);
  } catch (error) {
    deps.logger.error(
      {
        childThreadId: args.childThread.id,
        parentThreadId: args.parentThreadId,
        turnStatus: args.turnStatus,
        err: error,
      },
      childThreadTurnNotificationLogMessage(args.turnStatus),
    );
  }
}

function needsAttentionMessage(
  args: Pick<
    QueueChildThreadNeedsAttentionNotificationArgs,
    "blockerSummary" | "childThread"
  >,
) {
  return {
    input: buildChildThreadNeedsAttentionInput({
      blockerSummary: args.blockerSummary,
      childThread: args.childThread,
    }),
    systemMessageKind: systemMessageKindForTemplate(
      "systemMessageChildThreadNeedsAttention",
    ),
    systemMessageSubject: childThreadSubject(args.childThread),
  };
}

export async function queueChildThreadNeedsAttentionForChatParent(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: Omit<QueueChildThreadNeedsAttentionNotificationArgs, "interaction">,
): Promise<boolean> {
  return queueParentSystemMessage(deps, {
    ...needsAttentionMessage(args),
    parentThreadId: args.parentThreadId,
  });
}

export async function queueChildThreadNeedsAttentionNotificationBestEffort(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: QueueChildThreadNeedsAttentionNotificationArgs,
): Promise<void> {
  try {
    const { input, ...message } = needsAttentionMessage(args);
    const deliverAfter = args.interaction?.deliverAfter ?? null;
    if (
      isNativeTerminalThread(deps.db, args.parentThreadId) ||
      (deliverAfter !== null && deliverAfter > Date.now())
    ) {
      enqueueNativeParentNotice(deps, {
        holdWhileIdle: false,
        input,
        message,
        ...(args.interaction === undefined
          ? {}
          : { interaction: args.interaction }),
        parentThreadId: args.parentThreadId,
      });
      return;
    }
    await queueParentSystemMessage(deps, {
      input,
      parentThreadId: args.parentThreadId,
      ...message,
    });
  } catch (error) {
    deps.logger.error(
      {
        childThreadId: args.childThread.id,
        parentThreadId: args.parentThreadId,
        err: error,
      },
      "Failed to queue parent needs-attention notification",
    );
  }
}
