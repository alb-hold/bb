import {
  getEnvironment,
  getThread,
  getThreadSpawner,
} from "@bb/db";
import { describeMissingWorkspace } from "./missing-workspace.js";
import { assertNotNativeTerminalThread } from "./native-terminal-guard.js";
import type { DbConnection, DbTransaction, EnvironmentRow } from "@bb/db";
import type {
  ClientTurnRequestId,
  ThreadTurnRequestKind,
  PromptInput,
  QueuedMessageSystemNotice,
  ResolvedThreadExecutionOptions,
  Thread,
  ThreadTurnInitiator,
  TurnRequestTarget,
} from "@bb/domain";
import {
  flattenPromptInputGroups,
  isStandaloneBuiltinClearCommand,
} from "@bb/domain";
import type { SendMessageRequest } from "@bb/server-contract";
import { renderTemplate } from "@bb/templates";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  addRequestIdToTurnSubmitCommandPayload,
  buildExecutionOptions,
  buildThreadStartCommand,
  prepareTurnSubmitCommandPayload,
} from "./thread-commands.js";
import {
  appendPreparedClientTurnRequestedEventWithNotificationInTransaction,
  type AppendedClientTurnRequestWithNotification,
  createClientTurnRequestId,
  getActiveTurnId,
  type TurnRequestRetryMarker,
} from "./thread-events.js";
import { recoverThreadModelOverride } from "./thread-execution-override.js";
import {
  ensureThreadCanStartRequest,
  prepareReadyThreadTurnCommand,
} from "./thread-lifecycle.js";
import {
  dispatchTurnDuringReprovision,
  requireReadyThreadEnvironment,
} from "./thread-turn-dispatch.js";
import { resolveDispatchAuthor } from "./dispatch-author.js";
import { resolvePermissionEscalation } from "./thread-runtime-config.js";
import { resolveThreadRuntimeState } from "./thread-runtime-display.js";
import { recordAcceptedPromptHistoryEntry } from "../prompt-history.js";
import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import {
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  startLiveHostCommand,
} from "../hosts/live-command.js";
import { prepareTurnHostOnlineRpc } from "../hosts/online-rpc.js";
import {
  inactiveHostUnavailableDetails,
  threadNotWritableReasonForStatus,
  throwHostUnavailable,
  throwSenderThreadInvalid,
  throwThreadNotWritable,
} from "../lib/lifecycle-api-errors.js";
import { resolvePromptAttachmentReferences } from "../projects/attachments.js";
import { threadTargetHostId } from "./dispatch-attempt.js";
import { resolvePluginMentionContextInputs } from "../plugins/plugin-mentions.js";
import { clearThreadContext } from "./thread-context-clear.js";
import { withThreadSendGuard } from "./thread-context-mutation-guard.js";
import {
  runThreadLifecycleInTransaction,
  type ThreadLifecycleOutcome,
  type ThreadLifecycleTransactionDeps,
} from "./lifecycle/run.js";
import { finishThreadLifecycleInBackground } from "./lifecycle/finish.js";
import {
  prependDeferredFirstTurnContext,
  requireDeferredFirstTurnContextCurrent,
  resolveDeferredFirstTurnContext,
  type GroupedPrompt,
  type PromptWithGroups,
} from "./deferred-first-turn-context.js";
import type {
  TelemetryInitiator,
  TelemetryMessageSource,
} from "../system/telemetry.js";
import {
  initiatorTelemetryProperty,
  resolveTelemetryInitiator,
} from "./telemetry-initiator.js";
import { assertThreadHostAcceptsWork } from "./thread-host-admission.js";

type SendThreadMessageMode = SendMessageRequest["mode"];
type TextPromptInput = Extract<PromptInput, { type: "text" }>;
type SendThreadMessageTrigger = "auto-dispatch" | "user";

type SendThreadMessagePayload = SendMessageRequest & {
  inputGroups?: PromptInput[][];
};

interface SendThreadMessageArgs {
  beforeAppendInTransaction?: SendThreadMessageTransactionPreflight;
  checkDeliveredRetry?: SendThreadMessageTransactionPreflight;
  onTurnRequestCreated?: (requestId: string, turnId?: string) => void;
  retryOf?: TurnRequestRetryMarker;
  environment: EnvironmentRow;
  historyReplacement?: {
    forkSourceProviderThreadId: string | null;
    onCommandSettled?: () => void | Promise<void>;
  };
  originPluginId: string | null;
  payload: SendThreadMessagePayload;
  senderUserId: string | null;
  systemNotice?: QueuedMessageSystemNotice;
  thread: Thread;
  trigger: SendThreadMessageTrigger;
}

export interface ThreadSendRefusal {
  code: string;
  message: string;
}

export interface ThreadSendResult {
  messageSequence: number | null;
  requestId?: ClientTurnRequestId;
  refusal: ThreadSendRefusal | null;
}

interface DispatchedThreadSend {
  acceptance: Promise<ThreadSendRefusal | null>;
  messageSequence: number | null;
  requestId?: ClientTurnRequestId;
}

const NO_REFUSAL: DispatchedThreadSend = {
  acceptance: Promise.resolve(null),
  messageSequence: null,
};

interface TurnAcceptanceWatch {
  refuse: (error: Error, message?: string) => void;
  settle: () => void;
  result: Promise<ThreadSendRefusal | null>;
}

function watchTurnAcceptance(graceMs: number): TurnAcceptanceWatch {
  if (graceMs <= 0) {
    return {
      refuse: () => {},
      settle: () => {},
      result: NO_REFUSAL.acceptance,
    };
  }
  let resolve: (refusal: ThreadSendRefusal | null) => void = () => {};
  const result = new Promise<ThreadSendRefusal | null>((settle) => {
    resolve = settle;
  });
  const timer = setTimeout(() => resolve(null), graceMs);
  timer.unref?.();
  return {
    refuse: (error, message) => {
      clearTimeout(timer);
      resolve({
        code: error instanceof ApiError ? error.body.code : "turn_refused",
        message: message ?? error.message,
      });
    },
    settle: () => {
      clearTimeout(timer);
      resolve(null);
    },
    result,
  };
}

interface DescribeMissingWorkspaceRefusalArgs {
  environmentId: string;
  error: Error;
}

function describeMissingWorkspaceRefusal(
  deps: Pick<AppDeps, "db">,
  args: DescribeMissingWorkspaceRefusalArgs,
): string | undefined {
  return (
    describeMissingWorkspace(deps.db, {
      environmentId: args.environmentId,
      errorCode: args.error instanceof ApiError ? args.error.body.code : "",
      errorMessage: args.error.message,
    }) ?? undefined
  );
}

interface ResolveMessageSenderArgs {
  senderThreadId?: string;
  targetThread: Thread;
}

interface FormatAgentThreadInputArgs {
  input: PromptInput[];
  senderThreadId: string;
}

interface BuildAgentThreadMessageTextArgs {
  messageText: string;
  senderThreadId: string;
}

interface SendThreadMessageTransactionPreflightArgs {
  tx: DbTransaction;
}

interface SendThreadMessageQueueRequestArgs {
  requestEventSequence: number;
  tx: DbTransaction;
}

interface SendThreadMessageQueueRequestResult {
  lifecycle: ThreadLifecycleOutcome;
}

export interface SendThreadMessageTransactionPreflight {
  (args: SendThreadMessageTransactionPreflightArgs): void;
}

interface SendThreadMessageQueueRequest {
  (
    args: SendThreadMessageQueueRequestArgs,
  ): SendThreadMessageQueueRequestResult;
}

interface AppendAndQueueSendThreadMessageArgs {
  retryOf?: TurnRequestRetryMarker;
  beforeAppendInTransaction?: SendThreadMessageTransactionPreflight;
  db: DbConnection;
  environmentId: string | null;
  execution: ResolvedThreadExecutionOptions;
  initiator: ThreadTurnInitiator;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  originPluginId: string | null;
  queueInTransaction: SendThreadMessageQueueRequest;
  requestId: ClientTurnRequestId;
  senderThreadId: string | null;
  senderUserId: string | null;
  systemNotice: QueuedMessageSystemNotice | undefined;
  target: TurnRequestTarget;
  thread: Thread;
}

interface AppendAndQueueSendThreadMessageResult {
  lifecycle: ThreadLifecycleOutcome;
  request: AppendedClientTurnRequestWithNotification;
}

export function ensureThreadIsNotAwaitingUserInteraction(
  deps: Pick<AppDeps, "pendingInteractions">,
  threadId: string,
): void {
  if (
    !deps.pendingInteractions.hasTurnBoundPendingThreadInteraction(threadId)
  ) {
    return;
  }

  throw new ApiError(
    409,
    "awaiting_user_interaction",
    "Thread is awaiting user interaction. Resolve the pending interaction before sending another prompt.",
  );
}

export function ensureThreadIsWritable(
  thread: Thread,
  allowStopping = false,
): void {
  if (thread.archivedAt) {
    throwThreadNotWritable(thread, "archived", "Thread is archived");
  }
  if (thread.status === "stopping" && !allowStopping) {
    throwThreadNotWritable(thread, "stopping", "Thread is stopping");
  }
  if (thread.deletedAt !== null) {
    throwThreadNotWritable(thread, "deleted", "Thread is deleted");
  }
}

/**
 * The queue's own writability, which a requested stop does not revoke.
 *
 * Everything else a stopping thread rejects is work against the run that is
 * being torn down. The queue is the opposite: it holds what the user wants to
 * happen NEXT, and the seconds a stop takes to land are exactly when they
 * reach for it. Rows still cannot dispatch mid-stop — the dispatch checkpoint
 * queues them on a `stopping` wait — but composing, editing, reordering and
 * asking for one to go first all stay available.
 */
export function ensureThreadQueueIsWritable(thread: Thread): void {
  ensureThreadIsWritable(thread, true);
}

function hasCommandMention(input: readonly PromptInput[]): boolean {
  return input.some(
    (item) =>
      item.type === "text" &&
      item.mentions.some((mention) => mention.resource.kind === "command"),
  );
}

function resolveSendMode(
  thread: Thread,
  requestedMode: SendThreadMessageMode,
): "start" | "auto" | "steer" {
  if (requestedMode === "start") {
    if (thread.status === "active") {
      throwThreadNotWritable(
        thread,
        "already_active",
        "Thread is already active",
      );
    }
    return "start";
  }
  if (requestedMode === "steer" || requestedMode === "steer-if-active") {
    if (thread.status === "active") {
      return "steer";
    }
    if (
      thread.status === "idle" ||
      (requestedMode === "steer-if-active" && thread.status === "error")
    ) {
      return "start";
    }
    throwThreadNotWritable(
      thread,
      threadNotWritableReasonForStatus(thread.status),
      "Thread is not active",
    );
  }
  if (requestedMode === "queue-if-active") {
    if (thread.status === "active") {
      throwThreadNotWritable(
        thread,
        "already_active",
        "Thread is already active",
      );
    }
    return "start";
  }
  if (thread.status === "active") {
    return "auto";
  }
  return "start";
}

function ensureRuntimeCanAcceptActiveSend(
  deps: Pick<AppDeps, "db" | "hub">,
  args: Pick<SendThreadMessageArgs, "environment" | "thread">,
): void {
  if (args.thread.status !== "active") {
    return;
  }

  const runtime = resolveThreadRuntimeState(deps, {
    environmentHostId: args.environment.hostId,
    failure: null,
    status: args.thread.status,
  });
  if (runtime.displayStatus === "active") {
    return;
  }

  throwHostUnavailable(
    502,
    "Host daemon is not connected",
    inactiveHostUnavailableDetails(),
  );
}

export function resolveMessageSenderThreadId(
  deps: Pick<AppDeps, "db">,
  args: ResolveMessageSenderArgs,
): string | null {
  if (!args.senderThreadId || args.senderThreadId === args.targetThread.id) {
    return null;
  }

  const senderThread = getThread(deps.db, args.senderThreadId);
  if (!senderThread) {
    throwSenderThreadInvalid("not_found");
  }
  if (senderThread.deletedAt !== null) {
    throwSenderThreadInvalid("deleted");
  }

  return senderThread.id;
}

function buildAgentThreadMessageText(
  args: BuildAgentThreadMessageTextArgs,
): string {
  return renderTemplate("agentThreadMessage", {
    messageText: args.messageText,
    senderThreadId: args.senderThreadId,
  });
}

export function formatAgentThreadInput(
  args: FormatAgentThreadInputArgs,
): PromptInput[] {
  const firstTextIndex = args.input.findIndex((item) => item.type === "text");
  if (firstTextIndex === -1) {
    const textItem: TextPromptInput = {
      type: "text",
      text: buildAgentThreadMessageText({
        messageText: "",
        senderThreadId: args.senderThreadId,
      }),
      mentions: [],
    };
    return [textItem, ...args.input];
  }

  return args.input.map((item, index) => {
    if (index !== firstTextIndex || item.type !== "text") {
      return item;
    }
    return {
      ...item,
      text: buildAgentThreadMessageText({
        messageText: item.text,
        senderThreadId: args.senderThreadId,
      }),
    };
  });
}

export function appendPluginMentionContext(
  prompt: GroupedPrompt,
): Promise<GroupedPrompt>;
export function appendPluginMentionContext(
  prompt: PromptWithGroups,
): Promise<PromptWithGroups>;
export async function appendPluginMentionContext(
  prompt: PromptWithGroups,
): Promise<PromptWithGroups> {
  const pluginMentionContext = await resolvePluginMentionContextInputs(
    prompt.input,
  );
  if (pluginMentionContext.length === 0) {
    return prompt;
  }
  const inputGroups = prompt.inputGroups;
  return {
    input: [...prompt.input, ...pluginMentionContext],
    ...(inputGroups !== undefined
      ? {
          inputGroups:
            inputGroups.length > 0
              ? [
                  ...inputGroups.slice(0, -1),
                  [
                    ...inputGroups[inputGroups.length - 1]!,
                    ...pluginMentionContext,
                  ],
                ]
              : inputGroups,
        }
      : {}),
  };
}

export function countMessageSent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "config" | "telemetry">,
  args: {
    isChildThread: boolean;
    messageSource: TelemetryMessageSource;
    providerId: string;
    initiator: TelemetryInitiator;
  },
): void {
  deps.telemetry.count({
    name: "message_sent",
    provider: args.providerId,
    ...initiatorTelemetryProperty(deps.config.featureFlags, args.initiator),
    isChildThread: args.isChildThread,
    messageSource: args.messageSource,
  });
}

export function appendAndQueueSendThreadMessageInTransaction({
  retryOf,
  beforeAppendInTransaction,
  db,
  environmentId,
  execution,
  initiator,
  input,
  inputGroups,
  originPluginId,
  queueInTransaction,
  requestId,
  senderThreadId,
  senderUserId,
  systemNotice,
  target,
  thread,
}: AppendAndQueueSendThreadMessageArgs): AppendAndQueueSendThreadMessageResult {
  let lifecycle: ThreadLifecycleOutcome | null = null;
  const request = db.transaction(
    (tx) => {
      assertThreadHostAcceptsWork(tx, thread);
      beforeAppendInTransaction?.({ tx });
      const appended =
        appendPreparedClientTurnRequestedEventWithNotificationInTransaction(
          tx,
          {
            threadId: thread.id,
            environmentId,
            type: "client/turn/requested",
            ...(retryOf !== undefined ? { retryOf } : {}),
            input,
            ...(inputGroups !== undefined ? { inputGroups } : {}),
            execution,
            initiator,
            originPluginId,
            senderThreadId,
            senderUserId,
            ...(systemNotice !== undefined
              ? {
                  systemMessageKind: systemNotice.kind,
                  systemMessageSubject: systemNotice.subject,
                }
              : {}),
            requestMethod: "turn/start",
            source: "tell",
            target,
            requestId,
          },
        );
      recordAcceptedPromptHistoryEntry(
        { db: tx },
        {
          thread,
          input,
          initiator,
          target,
          requestSequence: appended.sequence,
        },
      );
      const queueResult = queueInTransaction({
        requestEventSequence: appended.sequence,
        tx,
      });
      lifecycle = queueResult.lifecycle;
      return appended;
    },
    { behavior: "immediate" },
  );
  if (lifecycle === null) {
    throw new Error(`Thread ${thread.id} send recorded no lifecycle outcome`);
  }
  return { lifecycle, request };
}

export function recordSentTurnRequestInTransaction(
  deps: ThreadLifecycleTransactionDeps,
  args: {
    hostId: string;
    kind: ThreadTurnRequestKind;
    requestId: ClientTurnRequestId;
    threadId: string;
  },
): ThreadLifecycleOutcome {
  const outcome = runThreadLifecycleInTransaction(deps, args.threadId, {
    type: "request.sent",
    request: {
      hostId: args.hostId,
      kind: args.kind,
      requestId: args.requestId,
      syncTitle: false,
    },
    now: Date.now(),
  });
  if (outcome.refusal !== null) {
    throw new ApiError(
      409,
      "invalid_request",
      `Thread ${args.threadId} cannot take a ${args.kind} request (${outcome.refusal})`,
    );
  }
  return outcome;
}

export async function sendThreadMessage(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendThreadMessageArgs,
): Promise<ThreadSendResult> {
  assertNotNativeTerminalThread(deps.db, args.thread.id);
  if (isStandaloneBuiltinClearCommand(args.payload.input)) {
    await clearThreadContext(deps, {
      beforeCommitInTransaction: ({ tx }) => {
        args.checkDeliveredRetry?.({ tx });
        args.beforeAppendInTransaction?.({ tx });
      },
      environment: args.environment,
      thread: args.thread,
      beforeClearInTransaction: (tx) => {
        const current = getThread(tx, args.thread.id);
        if (!current) {
          throw new ApiError(404, "thread_not_found", "Thread not found");
        }
      },
    });
    return { messageSequence: null, refusal: null };
  }
  const dispatched = await withThreadSendGuard(args.thread.id, () =>
    sendThreadMessageWithoutContextClear(deps, args),
  );
  return {
    refusal: await dispatched.acceptance,
      messageSequence: dispatched.messageSequence,
    ...(dispatched.requestId !== undefined
      ? { requestId: dispatched.requestId }
      : {}),
  };
}

async function sendThreadMessageWithoutContextClear(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: SendThreadMessageArgs,
): Promise<DispatchedThreadSend> {
  const { environment, payload, thread } = args;
  ensureThreadIsWritable(thread);
  if (args.trigger === "user") {
    ensureThreadIsNotAwaitingUserInteraction(deps, thread.id);
  }
  const mode = resolveSendMode(thread, payload.mode);
  const interrupt = payload.mode !== "steer-if-supported";
  ensureRuntimeCanAcceptActiveSend(deps, args);
  if (mode === "start") {
    ensureThreadCanStartRequest(thread);
  }
  const senderThreadId = resolveMessageSenderThreadId(deps, {
    senderThreadId: payload.senderThreadId,
    targetThread: thread,
  });
  let inputGroups = payload.inputGroups
    ? payload.inputGroups.map((inputGroup) =>
        senderThreadId
          ? formatAgentThreadInput({
              input: inputGroup,
              senderThreadId,
            })
          : inputGroup,
      )
    : undefined;
  let input =
    inputGroups !== undefined
      ? flattenPromptInputGroups(inputGroups)
      : senderThreadId
        ? formatAgentThreadInput({
            input: payload.input,
            senderThreadId,
          })
        : payload.input;
  ({ input, inputGroups } = await appendPluginMentionContext({
    input,
    ...(inputGroups !== undefined ? { inputGroups } : {}),
  }));
  const deferredFirstTurnContext =
    args.retryOf === undefined
      ? resolveDeferredFirstTurnContext(deps.db, thread.id)
      : null;
  ({ input, inputGroups } = prependDeferredFirstTurnContext(
    { input, ...(inputGroups !== undefined ? { inputGroups } : {}) },
    deferredFirstTurnContext,
  ));
  const beforeAppendInTransaction: SendThreadMessageTransactionPreflight = ({
    tx,
  }) => {
    args.checkDeliveredRetry?.({ tx });
    args.beforeAppendInTransaction?.({ tx });
    if (deferredFirstTurnContext) {
      requireDeferredFirstTurnContextCurrent(tx, {
        requestSequence: deferredFirstTurnContext.requestSequence,
        threadId: thread.id,
      });
    }
  };
  const resolvedInput = await resolvePromptAttachmentReferences({
    db: deps.db,
    dataDir: deps.config.dataDir,
    input,
    projectId: thread.projectId,
    hostId: threadTargetHostId(deps, thread),
  });
  const resolvedByInput = new Map(
    input.map((item, index) => [item, resolvedInput[index]!]),
  );
  input = resolvedInput;
  inputGroups = inputGroups?.map((group) =>
    group.map((item) => resolvedByInput.get(item) ?? item),
  );
  // Agent-originated CLI sends still appear as normal turn requests in the
  // timeline, while initiator lets policy distinguish the source. A retry is
  // `system` whatever the original was: nobody asked for it a second time, and
  // counting it as a user message would inflate every "messages sent" figure by
  // however many times the provider happened to be rate limited.
  const { initiator } = resolveDispatchAuthor({
    retrying: args.retryOf !== undefined,
    systemNotice: args.systemNotice !== undefined,
    senderThreadId,
    startedOnBehalfOf: null,
  });
  const shouldCaptureUserMessageSent =
    args.trigger === "user" && initiator === "user" && input.length > 0;
  const telemetryInitiator = resolveTelemetryInitiator({
    origin: args.payload.originPluginId === undefined ? null : "plugin",
    originPluginId: args.payload.originPluginId ?? null,
    initiator,
  });
  const expectedSteerTurnId =
    mode === "auto" || mode === "steer"
      ? getActiveTurnId(deps, thread.id)
      : null;
  const execution = await buildExecutionOptions(deps, payload, {
    threadId: thread.id,
  });
  const isManagedChild =
    thread.parentThreadId !== null ||
    getThreadSpawner(deps.db, thread.id) !== null;
  const usesChildModelPolicy =
    isManagedChild &&
    deps.providerRegistry.get(thread.providerId)?.childThreadModel != null;
  if (
    initiator === "user" &&
    senderThreadId === null &&
    args.retryOf === undefined &&
    (!usesChildModelPolicy || args.trigger === "user")
  ) {
    await recoverThreadModelOverride(deps, {
      model: usesChildModelPolicy ? payload.model : execution.model,
      modelSource: usesChildModelPolicy
        ? payload.executionInputSources === undefined
          ? "explicit"
          : payload.executionInputSources.model
        : "explicit",
      reasoningLevel: execution.reasoningLevel,
      reasoningLevelSource: usesChildModelPolicy
        ? payload.executionInputSources === undefined
          ? "explicit"
          : payload.executionInputSources.reasoningLevel
        : "explicit",
      thread,
    });
  }
  const permissionEscalation = resolvePermissionEscalation({
    initiator,
  });

  const reprovisionDispatch = await dispatchTurnDuringReprovision({
    beforeRequestAppendInTransaction: beforeAppendInTransaction,
    deps,
    environment,
    execution,
    initiator,
    input,
    inputGroups,
    originPluginId: args.originPluginId,
    ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
    senderThreadId,
    senderUserId: args.senderUserId,
    ...(args.systemNotice !== undefined
      ? {
          systemMessageKind: args.systemNotice.kind,
          systemMessageSubject: args.systemNotice.subject,
        }
      : {}),
    thread,
  });
  if (reprovisionDispatch !== null) {
    if (shouldCaptureUserMessageSent) {
      countMessageSent(deps, {
        isChildThread: thread.parentThreadId !== null,
        messageSource: "thread_send",
        providerId: thread.providerId,
        initiator: telemetryInitiator,
      });
    }
    return {
      ...NO_REFUSAL,
      messageSequence: reprovisionDispatch.messageSequence,
    };
  }
  const readyEnvironment = requireReadyThreadEnvironment(
    getEnvironment(deps.db, environment.id) ?? environment,
  );
  let target: TurnRequestTarget;
  if (mode === "start") {
    target = {
      kind:
        args.historyReplacement !== undefined &&
        args.historyReplacement.forkSourceProviderThreadId === null
          ? "thread-start"
          : "new-turn",
    };
  } else {
    target = {
      kind: mode,
      expectedTurnId: expectedSteerTurnId,
    };
  }

  const requestId = createClientTurnRequestId();

  if (mode === "start") {
    const commandArgs = {
      thread,
      input,
      ...(inputGroups !== undefined ? { inputGroups } : {}),
      requestId,
      execution,
      permissionEscalation,
      environment: {
        id: readyEnvironment.id,
        hostId: readyEnvironment.hostId,
        path: readyEnvironment.path,
        providerOwnsPath: readyEnvironment.providerOwnsPath,
        status: readyEnvironment.status,
      },
      projectId: thread.projectId,
      providerId: thread.providerId,
      syncGeneratedTitle: false,
    };
    const command = args.historyReplacement
      ? {
          command: await buildThreadStartCommand(deps, {
            ...commandArgs,
            fork:
              args.historyReplacement.forkSourceProviderThreadId === null
                ? null
                : {
                    sourceProviderThreadId:
                      args.historyReplacement.forkSourceProviderThreadId,
                  },
          }),
          mode: "thread.start" as const,
        }
      : await prepareReadyThreadTurnCommand(deps, {
          ...commandArgs,
          joinRunningTurn:
            payload.mode !== "start" &&
            args.retryOf === undefined &&
            !hasCommandMention(input)
              ? { interrupt }
              : null,
        });
    const preparedRpc =
      args.checkDeliveredRetry &&
      (await prepareTurnHostOnlineRpc(deps, {
        command: command.command,
        hostId: readyEnvironment.hostId,
        timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
      }).catch((error: unknown) => () => Promise.reject(error)));
    const queuedRequest = appendAndQueueSendThreadMessageInTransaction({
      ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
      beforeAppendInTransaction: ({ tx }) => {
        beforeAppendInTransaction({ tx });
        ensureThreadCanStartRequest(thread);
      },
      db: deps.db,
      environmentId: thread.environmentId,
      execution,
      initiator,
      input,
      inputGroups,
      originPluginId: args.originPluginId,
      queueInTransaction: ({ tx }) => ({
        lifecycle: recordSentTurnRequestInTransaction(
          { db: tx, hub: deps.hub, logger: deps.logger },
          {
            hostId: readyEnvironment.hostId,
            kind: command.mode === "turn.submit" ? "new-turn" : "thread-start",
            requestId,
            threadId: thread.id,
          },
        ),
      }),
      requestId,
      senderThreadId,
      senderUserId: args.senderUserId,
      systemNotice: args.systemNotice,
      target,
      thread,
    });
    deps.hub.notifyThread(
      thread.id,
      queuedRequest.request.notificationChanges,
      queuedRequest.request.notificationMetadata,
    );
    finishThreadLifecycleInBackground(deps, queuedRequest.lifecycle);
    args.onTurnRequestCreated?.(
      requestId,
      target.kind === "auto" || target.kind === "steer"
        ? (target.expectedTurnId ?? undefined)
        : undefined,
    );
    const acceptance =
      command.mode === "turn.submit"
        ? watchTurnAcceptance(deps.config.turnAcceptanceGraceMs)
        : null;
    const onHistoryReplacementSettled =
      args.historyReplacement?.onCommandSettled;
    startLiveHostCommand(deps, {
      command: command.command,
      hostId: readyEnvironment.hostId,
      ...(preparedRpc !== undefined ? { preparedRpc } : {}),
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
      onSettled: async () => {
        acceptance?.settle();
        await onHistoryReplacementSettled?.();
      },
      onError: ({ error }) => {
        deps.logger.warn(
          { err: error, threadId: thread.id },
          "Live ready turn command failed",
        );
        acceptance?.refuse(
          error,
          describeMissingWorkspaceRefusal(deps, {
            environmentId: readyEnvironment.id,
            error,
          }),
        );
      },
    });
    if (shouldCaptureUserMessageSent) {
      countMessageSent(deps, {
        isChildThread: thread.parentThreadId !== null,
        messageSource: "thread_send",
        providerId: thread.providerId,
        initiator: telemetryInitiator,
      });
    }
    return {
      acceptance:
        acceptance === null ? NO_REFUSAL.acceptance : acceptance.result,
      messageSequence: queuedRequest.request.sequence,
      requestId,
    };
  }

  await ensureHostSessionReadyForWork(deps, {
    hostId: readyEnvironment.hostId,
  });
  const preparedCommand = await prepareTurnSubmitCommandPayload(deps, {
    thread,
    input,
    ...(inputGroups !== undefined ? { inputGroups } : {}),
    execution,
    permissionEscalation,
    target: {
      mode,
      expectedTurnId: expectedSteerTurnId,
      interrupt,
    },
    environment: {
      id: readyEnvironment.id,
      hostId: readyEnvironment.hostId,
      path: readyEnvironment.path,
      providerOwnsPath: readyEnvironment.providerOwnsPath,
      status: readyEnvironment.status,
    },
  });
  const command = addRequestIdToTurnSubmitCommandPayload({
    preparedCommand,
    requestId,
  });
  const preparedRpc =
    args.checkDeliveredRetry &&
    (await prepareTurnHostOnlineRpc(deps, {
      command,
      hostId: readyEnvironment.hostId,
      timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    }).catch((error: unknown) => () => Promise.reject(error)));
  const queuedRequest = appendAndQueueSendThreadMessageInTransaction({
    ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
    beforeAppendInTransaction,
    db: deps.db,
    environmentId: thread.environmentId,
    execution,
    initiator,
    input,
    inputGroups,
    originPluginId: args.originPluginId,
    queueInTransaction: ({ tx }) => ({
      lifecycle: recordSentTurnRequestInTransaction(
        { db: tx, hub: deps.hub, logger: deps.logger },
        {
          hostId: readyEnvironment.hostId,
          kind: "steer",
          requestId,
          threadId: thread.id,
        },
      ),
    }),
    requestId,
    senderThreadId,
    senderUserId: args.senderUserId,
    systemNotice: args.systemNotice,
    target,
    thread,
  });
  deps.hub.notifyThread(
    thread.id,
    queuedRequest.request.notificationChanges,
    queuedRequest.request.notificationMetadata,
  );
  finishThreadLifecycleInBackground(deps, queuedRequest.lifecycle);
  args.onTurnRequestCreated?.(
    requestId,
    target.kind === "auto" || target.kind === "steer"
      ? (target.expectedTurnId ?? undefined)
      : undefined,
  );
  const acceptance = watchTurnAcceptance(deps.config.turnAcceptanceGraceMs);
  startLiveHostCommand(deps, {
    command,
    hostId: readyEnvironment.hostId,
    ...(preparedRpc !== undefined ? { preparedRpc } : {}),
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    onSettled: () => {
      acceptance.settle();
      finishThreadLifecycleInBackground(deps, queuedRequest.lifecycle);
    },
    onError: ({ error }) => {
      deps.logger.warn(
        { err: error, threadId: thread.id },
        "Live turn submit command failed",
      );
      acceptance.refuse(
        error,
        describeMissingWorkspaceRefusal(deps, {
          environmentId: readyEnvironment.id,
          error,
        }),
      );
    },
  });
  if (shouldCaptureUserMessageSent) {
    countMessageSent(deps, {
      isChildThread: thread.parentThreadId !== null,
      messageSource: "thread_send",
      providerId: thread.providerId,
      initiator: telemetryInitiator,
    });
  }
  return {
    acceptance: acceptance.result,
    messageSequence: queuedRequest.request.sequence,
    requestId,
  };
}
