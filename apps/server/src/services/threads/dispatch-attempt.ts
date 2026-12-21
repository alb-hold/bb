import { sql } from "drizzle-orm";
import {
  requestQueuedMachineReadiness,
  requestQueuedMessageDispatch,
} from "./queued-message-dispatch.js";
import {
  cancelPreparingMachinePause,
  isMachineWaitingForExecution,
} from "../machines/lifecycle.js";
import {
  deleteClaimedQueuedThreadMessageBatchInTransaction,
  environments,
  getThreadStartupContext,
  getEnvironment,
  getAppSettings,
  hasLiveQueuedRetry,
  isAppUpdateSendHoldSet,
  type EnvironmentRow,
  getThread,
  getThreadSpawner,
  isQueuedMessageAutoSendPaused,
  listRunningThreads,
  type ClaimedQueuedThreadMessageRow,
  type RunningThreadRow,
  isThreadCopyingForkHistory,
  type ThreadWithPendingInteractionState,
} from "@bb/db";
import {
  createStandaloneBuiltinCompactCommandInput,
  isStandaloneBuiltinClearCommand,
  promptInputSchema,
  type PromptInput,
  type QueuedMessagePayload,
  type QueuedMessageDeliveryMode,
  type QueuedMessageSystemNotice,
  type QueuedMessageWaitingOn,
  type ResolvedThreadExecutionOptions,
  startedOnBehalfOfSchema,
  type StartedOnBehalfOf,
  type Thread,
  type ThreadCreateOrigin,
  type ThreadQueuedMessage,
} from "@bb/domain";
import {
  QUEUED_MESSAGE_INBOX_HOLD_LIMIT_MS,
  QUEUED_MESSAGE_INBOX_WAITING_ON,
} from "@bb/domain/queued-message-inbox";
import type { SendMessageRequest } from "@bb/server-contract";
import type { PluginDispatchEnvironmentIntent } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { requirePublicProject } from "../lib/entity-lookup.js";
import {
  goneThreadEnvironmentDetails,
  throwThreadNotWritable,
} from "../lib/lifecycle-api-errors.js";
import { resolvePromptAttachmentReferences } from "../projects/attachments.js";
import { DeliveredRetryDetected } from "./delivered-retry.js";
import {
  dispatchEnvironmentAndHost,
  dispatchExecutionSources,
  dispatchWaitReasonForPass,
  hasMessageDispatchHooks,
  noteDispatchRequeued,
  runMessageDispatchHookPass,
  type DispatchAttemptKind,
} from "./dispatch-hooks.js";
import {
  createQueuedMessageAutoSendPausedError,
  createQueuedMessageClaimLostError,
  recordQueuedMessageWait,
  settleQueueRowDispatched,
  ThreadQueueScopeChangedError,
  type QueuedDispatchMessage,
} from "./queue-waits.js";
import { runThreadLifecycleInTransaction } from "./lifecycle/run.js";
import {
  isServerPlacedProvider,
  isServerPlacedProviderSteerable,
  sendServerPlacedThreadMessage,
} from "./server-placed-thread.js";
import { buildExecutionOptions } from "./thread-commands.js";
import { prepareThreadModelOverrideRecovery } from "./thread-execution-override.js";
import {
  getActiveTurnId,
  isActiveTurnMainRunIdle,
  isManualCompactionActive,
} from "./thread-events.js";
import { requireThreadCommandEnvironment } from "./thread-command-environment.js";
import { assertThreadHostAcceptsWork } from "./thread-host-admission.js";
import {
  requestThreadProvision,
  scheduleThreadProvisioningAdvance,
} from "./thread-provisioning.js";
import {
  threadForkDescriptorSchema,
  threadProvisionEnvironmentIntentSchema,
} from "./thread-startup-store.js";
import {
  persistedThreadProvisionContextSchema,
  readThreadStartupContextOfKind,
} from "./thread-startup-store.js";
import {
  buildThreadStatusChangeMetadata,
  toThreadResponseFromThread,
} from "./thread-runtime-display.js";
import { toThreadQueuedMessage } from "./thread-queued-messages.js";
import { isPreStartThreadStatus } from "./thread-status.js";
import {
  claimWorkspaceForTurn,
  releaseWorkspaceForThread,
} from "./workspace-write-serialization.js";
import {
  listSharedWorkspaceActiveThreadIds,
  SHARED_WORKSPACE_ISOLATION_INSTRUCTION,
} from "./workspace-awareness.js";
import { queueInputForStartingTurn } from "./thread-turn-starting.js";
import {
  ensureThreadIsWritable,
  formatAgentThreadInput,
  resolveMessageSenderThreadId,
  sendThreadMessage,
  type SendThreadMessageTransactionPreflight,
  type ThreadSendRefusal,
} from "./thread-send.js";
import {
  resolveDispatchAuthor,
  type DispatchAuthor,
} from "./dispatch-author.js";
import type { TurnRequestRetryMarker } from "./thread-events.js";
import { restoreInterruptedThreadStartupRequest } from "./thread-provisioning.js";
import { markTurnTraceSpan } from "../system/turn-trace.js";
import {
  assertRequestedModelAllowed,
  assertRequestedModelAllowedForCurrentScope,
} from "./child-thread-model.js";

export const pendingThreadStartContextSchema = z.object({
  environmentIntent: threadProvisionEnvironmentIntentSchema,
  fork: threadForkDescriptorSchema.nullable(),
  providerInput: z.array(promptInputSchema).optional(),
  startedOnBehalfOf: startedOnBehalfOfSchema.nullable(),
  titleProvided: z.boolean(),
});
export type PendingThreadStartContext = z.infer<
  typeof pendingThreadStartContextSchema
>;

export function readPendingThreadStartContext(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): PendingThreadStartContext | null {
  return readThreadStartupContextOfKind(
    deps.db,
    threadId,
    "pending",
    pendingThreadStartContextSchema,
  );
}

export function hostIdForEnvironmentIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  intent: PendingThreadStartContext["environmentIntent"],
): string | null {
  if (intent.type === "reuse") {
    return getEnvironment(deps.db, intent.environmentId)?.hostId ?? null;
  }
  return intent.machine.type === "existing" ? intent.machine.hostId : null;
}

function toPluginEnvironmentIntent(
  intent: PendingThreadStartContext["environmentIntent"],
): PluginDispatchEnvironmentIntent {
  switch (intent.type) {
    case "reuse":
      return { kind: "environment", environmentId: intent.environmentId };
    case "provider":
      return {
        kind: "provider",
        environmentProviderId: intent.environmentProviderId,
        machine: intent.machine,
        inputs: intent.inputs,
      };
  }
}

const startupIntentSchema = z.discriminatedUnion("kind", [
  pendingThreadStartContextSchema.extend({ kind: z.literal("pending") }),
  persistedThreadProvisionContextSchema.extend({
    kind: z.literal("provisioning"),
  }),
  z.object({ kind: z.literal("dispatched") }),
]);

function storedEnvironmentIntent(stored: string | null) {
  if (stored === null) return null;
  const context = startupIntentSchema.parse(JSON.parse(stored));
  if (context.kind === "dispatched") return null;
  return context.kind === "pending"
    ? context.environmentIntent
    : context.request.environmentIntent;
}

function intendedThreadIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
) {
  return storedEnvironmentIntent(getThreadStartupContext(deps.db, threadId));
}

export function listIntendedThreadHosts(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threads: readonly ThreadWithPendingInteractionState[],
): Map<string, string> {
  const hosts = new Map<string, string>();
  const reused = new Map<string, string>();
  for (const thread of threads) {
    if (
      thread.environmentHostId !== null ||
      (thread.status !== "pending" && thread.status !== "starting")
    )
      continue;
    const intent = storedEnvironmentIntent(thread.startupContext);
    if (intent?.type === "reuse") reused.set(thread.id, intent.environmentId);
    else if (intent?.machine.type === "existing")
      hosts.set(thread.id, intent.machine.hostId);
  }
  if (reused.size === 0) return hosts;
  const ids = JSON.stringify([...new Set(reused.values())]);
  const rows = deps.db
    .select({ id: environments.id, hostId: environments.hostId })
    .from(environments)
    .where(sql`${environments.id} IN (SELECT value FROM json_each(${ids}))`)
    .all();
  const byEnvironment = new Map(rows.map((row) => [row.id, row.hostId]));
  for (const [threadId, environmentId] of reused) {
    const hostId = byEnvironment.get(environmentId);
    if (hostId !== undefined) hosts.set(threadId, hostId);
  }
  return hosts;
}

export function intendedThreadEnvironmentIntent(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  thread: Pick<Thread, "id" | "environmentId">,
): PluginDispatchEnvironmentIntent | null {
  if (thread.environmentId !== null) {
    return { kind: "environment", environmentId: thread.environmentId };
  }
  const intent = intendedThreadIntent(deps, thread.id);
  return intent === null ? null : toPluginEnvironmentIntent(intent);
}

export function intendedThreadHostId(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): string | null {
  const intent = intendedThreadIntent(deps, threadId);
  return intent === null ? null : hostIdForEnvironmentIntent(deps, intent);
}

export function threadTargetHostId(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  thread: Pick<Thread, "id" | "environmentId">,
): string | null {
  return thread.environmentId !== null
    ? (getEnvironment(deps.db, thread.environmentId)?.hostId ?? null)
    : intendedThreadHostId(deps, thread.id);
}

export function listRunningThreadsWithIntendedHosts(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
): RunningThreadRow[] {
  return listRunningThreads(deps.db).map((row) =>
    row.hostId !== null
      ? row
      : { ...row, hostId: intendedThreadHostId(deps, row.id) },
  );
}

export type DispatchAttemptSource = (
  | { kind: "inline" }
  | {
      kind: "drain";
      claimed: ClaimedQueuedThreadMessageRow[];
      respectManualStopPause: boolean;
      sendNow: boolean;
    }
  | {
      kind: "operation";
      environment: EnvironmentRow;
      beforeAppendInTransaction?: SendThreadMessageTransactionPreflight;
      historyReplacement?: {
        forkSourceProviderThreadId: string | null;
        onCommandSettled?: () => void | Promise<void>;
      };
    }
) & { checkDeliveredRetry?: SendThreadMessageTransactionPreflight };

export interface DispatchAttemptArgs {
  thread: Thread;
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] };
  source: DispatchAttemptSource;
  startContext?: PendingThreadStartContext;
  queuePayload: QueuedMessagePayload;
  pluginSubmission: import("@get-bb/plugin-sdk").MessageDispatchHookContext["experimental_submission"];
  systemNotice?: QueuedMessageSystemNotice | null;
  retryOf?: TurnRequestRetryMarker;
  origin: ThreadCreateOrigin | null;
  originPluginId: string | null;
  senderUserId: string | null;
  startedOnBehalfOf: StartedOnBehalfOf | null;
  executionDefaults?: Parameters<typeof buildExecutionOptions>[2];
  onTurnRequestCreated?: (requestId: string, turnId?: string) => void;
  trigger: "auto-dispatch" | "user";
}

export type DispatchAttemptOutcome =
  | {
      kind: "dispatched";
      messageSequence: number | null;
      refusal?: ThreadSendRefusal | null;
      turnRequestId?: string;
    }
  | { kind: "queued"; entry: ThreadQueuedMessage };

export function resolveDispatchAttemptKind(
  thread: Thread,
  mode: SendMessageRequest["mode"],
): DispatchAttemptKind {
  if (thread.status !== "active") return "start-turn";
  return mode === "steer" ||
    mode === "steer-if-active" ||
    mode === "steer-if-supported" ||
    mode === "auto"
    ? "join-turn"
    : "start-turn";
}

export function attemptDispatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
): Promise<DispatchAttemptOutcome> {
  return runDispatchAttempt(deps, args, {
    deliveryMode: deliveryModeForSendMode(args.payload.mode),
    reattempted: false,
  });
}

function deliveryModeForSendMode(
  mode: SendMessageRequest["mode"],
): QueuedMessageDeliveryMode {
  if (mode === "queue-if-active" || mode === "start" || mode === "inbox") {
    return "queue";
  }
  return mode === "steer-if-supported" ? "steer-if-supported" : "steer";
}

async function runOperationDispatch(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  source: Extract<DispatchAttemptSource, { kind: "operation" }>,
): Promise<DispatchAttemptOutcome> {
  const sent = await sendThreadMessage(deps, {
    environment: source.environment,
    originPluginId: args.originPluginId,
    payload: args.payload,
    senderUserId: args.senderUserId,
    thread: args.thread,
    trigger: args.trigger,
    ...(source.checkDeliveredRetry !== undefined
      ? { checkDeliveredRetry: source.checkDeliveredRetry }
      : {}),
    ...(source.beforeAppendInTransaction !== undefined
      ? { beforeAppendInTransaction: source.beforeAppendInTransaction }
      : {}),
    ...(source.historyReplacement !== undefined
      ? { historyReplacement: source.historyReplacement }
      : {}),
  });
  return {
    kind: "dispatched",
    messageSequence: sent.messageSequence,
    refusal: sent.refusal,
  };
}

interface DispatchAttemptRun {
  deliveryMode: QueuedMessageDeliveryMode;
  reattempted: boolean;
}

async function runDispatchAttempt(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  run: DispatchAttemptRun,
): Promise<DispatchAttemptOutcome> {
  const { thread } = args;
  let { payload } = args;
  if (args.source.kind === "operation") {
    return runOperationDispatch(deps, args, args.source);
  }
  // A stopping thread is writable HERE and nowhere upstream: the checkpoint
  // below turns it into a core wait, which is a truthful "not yet" the row can
  // recover from, rather than the 409 that used to make a stop a dead end for
  // everything the user lined up behind it.
  ensureThreadIsWritable(thread, true);
  if (isThreadCopyingForkHistory(deps.db, thread.id)) {
    throw new ApiError(
      409,
      "fork_history_copying",
      "This fork is still copying its history; send the message again once it finishes",
    );
  }
  assertThreadHostAcceptsWork(deps.db, thread);
  await deps.providerRegistry.whenProviderRegistered(thread.providerId);
  if (
    args.source.kind !== "drain" &&
    thread.environmentId === null &&
    deps.providerRegistry.get(thread.providerId) === null
  ) {
    throw new ApiError(
      409,
      "invalid_request",
      `This thread's provider "${thread.providerId}" is not running on this bb server, so the thread can be read but not continued. The plugin that provides it is off, not installed, or behind an experiment that is off.`,
    );
  }
  const initialCurrentThread = getThread(deps.db, thread.id);
  if (initialCurrentThread?.parentThreadId !== thread.parentThreadId) {
    if (
      args.source.kind === "inline" &&
      args.trigger === "user" &&
      args.retryOf === undefined
    ) {
      assertRequestedModelAllowedForCurrentScope(deps, {
        threadId: thread.id,
        model: payload.model,
        providerId: thread.providerId,
        sources: payload.executionInputSources,
      });
    }
    return reattemptDispatchForThreadChange(
      deps,
      args,
      initialCurrentThread,
      run,
    );
  }
  if (
    args.source.kind === "inline" &&
    args.trigger === "user" &&
    args.retryOf === undefined
  ) {
    const currentChildScope = thread.parentThreadId
      ? "parent"
      : getThreadSpawner(deps.db, thread.id) === null
        ? null
        : "spawner";
    await assertRequestedModelAllowed(deps, {
      threadId: thread.id,
      childScope: currentChildScope,
      model: payload.model,
      providerId: thread.providerId,
      sources: payload.executionInputSources,
    });
  }
  let inboxHoldUntil: number | null = null;
  if (payload.mode === "inbox") {
    const { deliverBy, ...rest } = payload;
    const holdUntil = Math.min(
      Date.now() + QUEUED_MESSAGE_INBOX_HOLD_LIMIT_MS,
      deliverBy ?? Number.POSITIVE_INFINITY,
    );
    inboxHoldUntil = holdUntil > Date.now() ? holdUntil : null;
    payload = { ...rest, mode: "queue-if-active" };
    args = { ...args, payload };
  }
  if (
    payload.mode === "queue-if-active" &&
    isActiveTurnMainRunIdle(deps, thread)
  ) {
    payload = {
      ...payload,
      mode: args.source.kind === "drain" ? "auto" : "steer-if-active",
    };
    args = { ...args, payload };
  }
  if (args.trigger === "user" && args.source.kind === "inline") {
    const input = await resolvePromptAttachmentReferences({
      db: deps.db,
      dataDir: deps.config.dataDir,
      input: payload.input,
      projectId: thread.projectId,
      hostId: threadTargetHostId(deps, thread),
    });
    payload = { ...payload, input };
    args = { ...args, payload };
  }
  const senderThreadId = resolveMessageSenderThreadId(deps, {
    ...(payload.senderThreadId !== undefined
      ? { senderThreadId: payload.senderThreadId }
      : {}),
    targetThread: thread,
  });

  const systemNotice = args.systemNotice ?? null;
  const interruptedStartupRequest =
    systemNotice === null &&
    (thread.status === "error" || thread.status === "idle") &&
    thread.environmentId === null
      ? await restoreInterruptedThreadStartupRequest(deps, thread.id)
      : null;
  const firstDispatch =
    systemNotice === null &&
    (thread.status === "pending" || interruptedStartupRequest !== null);
  const retryStartContext: PendingThreadStartContext | null =
    interruptedStartupRequest === null
      ? null
      : {
          environmentIntent: interruptedStartupRequest.environmentIntent,
          fork: interruptedStartupRequest.fork,
          startedOnBehalfOf: args.startedOnBehalfOf,
          titleProvided: interruptedStartupRequest.titleProvided,
        };
  const author = resolveDispatchAuthor({
    retrying: args.retryOf !== undefined,
    systemNotice: systemNotice !== null,
    senderThreadId,
    startedOnBehalfOf: args.startedOnBehalfOf,
  });
  const claimed = args.source.kind === "drain" ? args.source.claimed : null;
  const sendNow = args.source.kind === "drain" && args.source.sendNow;
  const respectManualStopPause =
    args.source.kind === "drain" && args.source.respectManualStopPause;
  const attempt = resolveDispatchAttemptKind(thread, payload.mode);
  const serverPlaced = isServerPlacedProvider(deps, thread.providerId);
  const heldUntilTurnEnds =
    serverPlaced && !isServerPlacedProviderSteerable(deps, thread.providerId);

  const execution = await buildExecutionOptions(
    deps,
    payload,
    args.executionDefaults ?? { threadId: thread.id },
  );
  const executionInputSources =
    claimed?.[0]?.executionInputSources ?? payload.executionInputSources ?? {};
  const { compactFirst: _compactFirst, ...messagePayload } = payload;
  let resolvedPayload = resolveExecutionIntoPayload(messagePayload, execution);
  const isExplicitInlineUserRequest =
    args.source.kind === "inline" &&
    args.trigger === "user" &&
    args.retryOf === undefined &&
    senderThreadId === null;
  const hasChildModelPolicy =
    (thread.parentThreadId !== null ||
      getThreadSpawner(deps.db, thread.id) !== null) &&
    deps.providerRegistry.get(thread.providerId)?.childThreadModel != null;
  const queuedMessage: QueuedDispatchMessage = {
    input: resolvedPayload.input,
    execution,
    senderThreadId,
    origin: args.origin,
    originPluginId: args.originPluginId,
    senderUserId: args.senderUserId,
    requestedBy: args.startedOnBehalfOf,
    payload: args.queuePayload,
    systemNotice,
    deliveryMode: run.deliveryMode,
    resendOfClientRequestId: payload.retryOfClientRequestId ?? null,
    requestedModel: payload.model,
    executionInputSources,
    compactFirst: payload.compactFirst === true,
  };

  const prepareQueueOverrideRecovery = async (): Promise<void> => {
    if ("overrideRecovery" in queuedMessage) return;
    queuedMessage.overrideRecovery = null;
    if (isExplicitInlineUserRequest && hasChildModelPolicy) {
      try {
        queuedMessage.overrideRecovery =
          await prepareThreadModelOverrideRecovery(deps, {
            model: payload.model,
            modelSource:
              payload.executionInputSources === undefined
                ? "explicit"
                : payload.executionInputSources.model,
            reasoningLevel: execution.reasoningLevel,
            reasoningLevelSource:
              payload.executionInputSources === undefined
                ? "explicit"
                : payload.executionInputSources.reasoningLevel,
            thread,
          });
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          error.status !== 503 ||
          error.body.code !== "model_catalog_unavailable"
        ) {
          throw error;
        }
      }
    }
  };

  const waitOn = async (
    waitingOn: QueuedMessageWaitingOn,
    options?: {
      recheckAt?: number | null;
      sendAt?: number | null;
      requireThreadStatus?: Thread["status"];
    },
  ): Promise<DispatchAttemptOutcome> => {
    await prepareQueueOverrideRecovery();
    const waitSendAt =
      options?.sendAt !== undefined
        ? options.sendAt
        : waitingOn.kind === "time"
          ? (payload.sendAt ?? null)
          : futureSendAt(payload.sendAt, sendNow);
    const entry = recordQueuedMessageWait(deps, {
      thread,
      message: {
        ...queuedMessage,
        compactFirst: payload.compactFirst === true,
      },
      placement:
        retriesGoFirst && args.queuePayload.kind === "retry" ? "front" : "back",
      waitingOn,
      sendAt: waitSendAt,
      recheckAt: options?.recheckAt ?? null,
      claimed,
      ...(options?.requireThreadStatus !== undefined
        ? { requireThreadStatus: options.requireThreadStatus }
        : {}),
    });
    if (entry === null) {
      return { kind: "dispatched", messageSequence: null };
    }
    return { kind: "queued", entry };
  };
  const retriesGoFirst = getAppSettings(deps.db).resumeThreadsAfterRestart;

  const admitted: { value: PendingThreadAdmission | null } = {
    value: null,
  };
  const continued: {
    outcome: DispatchAttemptOutcome | null;
    reattemptThread: Thread | null;
    scopeChanged: boolean;
  } = {
    outcome: null,
    reattemptThread: null,
    scopeChanged: false,
  };

  const continueThroughCoreWaits = async (): Promise<void> => {
    const sendAt = payload.sendAt ?? null;
    if (!sendNow && sendAt !== null && sendAt > Date.now()) {
      continued.outcome = await waitOn({ kind: "time" });
      return;
    }

    if (
      inboxHoldUntil !== null &&
      !sendNow &&
      !firstDispatch &&
      thread.status === "idle"
    ) {
      continued.outcome = await waitOn(QUEUED_MESSAGE_INBOX_WAITING_ON, {
        sendAt: inboxHoldUntil,
        requireThreadStatus: "idle",
      });
      return;
    }

    if (isAppUpdateSendHoldSet(deps.db)) {
      continued.outcome = await waitOn({ kind: "app-update" });
      return;
    }

    if (
      claimed !== null &&
      !sendNow &&
      args.queuePayload.kind !== "retry" &&
      retriesGoFirst &&
      hasLiveQueuedRetry(deps.db, thread.id)
    ) {
      continued.outcome = await waitOn({ kind: "thread-busy" });
      return;
    }

    if (thread.status === "stopping") {
      continued.outcome = await waitOn({ kind: "stopping" });
      return;
    }

    const currentThread = getThread(deps.db, thread.id);
    if (currentThread === null) {
      throw new ApiError(404, "thread_not_found", "Thread not found");
    }
    if (
      currentThread.status !== thread.status ||
      currentThread.environmentId !== thread.environmentId ||
      currentThread.archivedAt !== thread.archivedAt ||
      currentThread.deletedAt !== thread.deletedAt
    ) {
      continued.reattemptThread = currentThread;
      continued.scopeChanged = false;
      return;
    }

    if (
      systemNotice !== null &&
      thread.environmentId === null &&
      !serverPlaced
    ) {
      continued.outcome = await waitOn({ kind: "provisioning" });
      return;
    }

    if (thread.status === "active" && payload.mode === "start") {
      throwThreadNotWritable(
        thread,
        "already_active",
        "Thread is already active",
      );
    }

    const { environment: dispatchEnvironment, host: dispatchHost } =
      dispatchEnvironmentAndHost(deps, thread.environmentId);
    if (
      dispatchHost !== null &&
      isMachineWaitingForExecution(deps, dispatchHost.id)
    ) {
      cancelPreparingMachinePause(deps, dispatchHost.id);
      continued.outcome = await waitOn({
        kind: "host-offline",
        hostName: dispatchHost.name,
      });
      requestQueuedMachineReadiness(deps, dispatchHost.id);
      return;
    }

    if (
      thread.status === "active" &&
      (heldUntilTurnEnds ||
        attempt === "start-turn" ||
        (run.deliveryMode === "queue" &&
          !isActiveTurnMainRunIdle(deps, currentThread)))
    ) {
      continued.outcome = await waitOn({ kind: "thread-busy" });
      return;
    }

    if (
      dispatchEnvironment !== null &&
      goneThreadEnvironmentDetails(dispatchEnvironment) === null &&
      dispatchHost !== null &&
      !deps.hub.hasDaemonForHost(dispatchHost.id)
    ) {
      continued.outcome = await waitOn({
        kind: "host-offline",
        hostName: dispatchHost.name,
      });
      return;
    }

    if (payload.mode !== "start" && isManualCompactionActive(deps, thread)) {
      continued.outcome = await waitOn({ kind: "thread-busy" });
      return;
    }
    if (
      currentThread.status === "active" &&
      resolveDispatchAttemptKind(currentThread, payload.mode) === "join-turn" &&
      getActiveTurnId(deps, thread.id) === null
    ) {
      await prepareQueueOverrideRecovery();
      const outcome = queueInputForStartingTurn(deps, {
        claimed,
        input: queuedMessage,
        threadId: thread.id,
        expectedParentThreadId: thread.parentThreadId,
      });
      if (outcome.kind === "queued" || outcome.kind === "dispatched") {
        continued.outcome = outcome;
        return;
      }
      if (outcome.kind === "retry") {
        continued.reattemptThread = outcome.thread;
        continued.scopeChanged = false;
        return;
      }
    }
    if (!firstDispatch && isPreStartThreadStatus(thread.status)) {
      continued.outcome = await waitOn({ kind: "provisioning" });
      return;
    }
    if (
      payload.mode !== "start" &&
      deps.pendingInteractions.hasTurnBoundPendingThreadInteraction(thread.id)
    ) {
      continued.outcome = await waitOn({ kind: "interaction" });
      return;
    }

    if (payload.compactFirst === true) {
      await compactThreadContext(deps, thread, args.senderUserId);
      const { compactFirst: _compacted, ...request } = payload;
      payload = request;
      args = { ...args, payload };
      continued.outcome = await waitOn({ kind: "thread-busy" });
      requestQueuedMessageDispatch(deps, {
        kind: "thread-ready",
        threadId: thread.id,
      });
      return;
    }

    const workspaceClaim = claimWorkspaceForTurn(deps, {
      environment: dispatchEnvironment,
      threadId: thread.id,
    });
    const activeWorkspaceNeighbourId =
      dispatchEnvironment === null
        ? null
        : (listSharedWorkspaceActiveThreadIds(
            deps.db,
            dispatchEnvironment,
          ).find((threadId) => threadId !== thread.id) ?? null);
    const workspaceOwnerThreadId = workspaceClaim.acquired
      ? activeWorkspaceNeighbourId
      : workspaceClaim.holderThreadId;
    if (systemNotice === null && workspaceOwnerThreadId !== null) {
      const instruction: PromptInput = {
        type: "text",
        text: `${SHARED_WORKSPACE_ISOLATION_INSTRUCTION} The current shared-workspace owner is ${workspaceOwnerThreadId}.`,
        mentions: [],
        visibility: "agent-only",
      };
      const input = resolvedPayload.input.some(
        (item) =>
          item.type === "text" &&
          item.visibility === "agent-only" &&
          item.text.includes(SHARED_WORKSPACE_ISOLATION_INSTRUCTION),
      )
        ? resolvedPayload.input
        : [instruction, ...resolvedPayload.input];
      resolvedPayload = {
        ...resolvedPayload,
        input,
      };
      queuedMessage.input = resolvedPayload.input;
    }

    if (firstDispatch && !serverPlaced) {
      admitted.value = await admitPendingThread(deps, {
        author,
        checkDeliveredRetry: args.source.checkDeliveredRetry,
        originPluginId: args.originPluginId,
        claimed,
        assertExplicitModel:
          args.source.kind === "inline" &&
          args.trigger === "user" &&
          args.retryOf === undefined,
        execution,
        payload:
          senderThreadId === null
            ? resolvedPayload
            : {
                ...resolvedPayload,
                input: formatAgentThreadInput({
                  input: resolvedPayload.input,
                  senderThreadId,
                }),
              },
        respectManualStopPause,
        retryOf: args.retryOf,
        senderUserId: args.senderUserId,
        startContext: args.startContext ?? retryStartContext,
        thread,
      });
      if (admitted.value === null) {
        continued.reattemptThread = getThread(deps.db, thread.id);
      }
    }
  };

  try {
    if (!sendNow && hasMessageDispatchHooks()) {
      const outcome = await runMessageDispatchHookPass(deps, {
        thread,
        threadResponse: toThreadResponseFromThread(deps, { thread }),
        project: requirePublicProject(deps.db, thread.projectId),
        environmentId: thread.environmentId,
        intendedHostId:
          thread.environmentId !== null
            ? null
            : intendedThreadHostId(deps, thread.id),
        environmentIntent: intendedThreadEnvironmentIntent(deps, thread),
        input: resolvedPayload.input,
        requestedExecution: {
          providerId: thread.providerId,
          model: execution.model,
          reasoningLevel: execution.reasoningLevel,
          serviceTier: execution.serviceTier,
          permissionMode: execution.permissionMode,
        },
        executionSources: dispatchExecutionSources(executionInputSources),
        attempt,
        initiator: author.initiator,
        senderThreadId: author.senderThreadId,
        origin: args.origin,
        originPluginId: args.originPluginId,
        startedOnBehalfOf: args.startedOnBehalfOf,
        parentThreadId: thread.parentThreadId,
        queuedMessages: claimed?.map(toThreadQueuedMessage) ?? [],
        pluginSubmission: args.pluginSubmission,
        continueAfterHooks: continueThroughCoreWaits,
      });
      if (outcome.kind === "wait") {
        if (claimed !== null) {
          noteDispatchRequeued(thread.id, outcome.waiter.pluginId);
        }
        return await waitOn(
          {
            kind: "plugin",
            pluginId: outcome.waiter.pluginId,
            reason: dispatchWaitReasonForPass(outcome),
          },
          { recheckAt: outcome.waiter.recheckAt },
        );
      }
    } else {
      await continueThroughCoreWaits();
    }
  } catch (error) {
    if (error instanceof DeliveredRetryDetected) {
      releaseWorkspaceForThread(deps, thread);
      throw error;
    }
    if (
      !(error instanceof ThreadQueueScopeChangedError) &&
      !(error instanceof DispatchThreadScopeChangedError)
    ) {
      throw error;
    }
    continued.reattemptThread = getThread(deps.db, thread.id);
    continued.scopeChanged = true;
  }

  if (continued.outcome !== null) {
    return continued.outcome;
  }
  if (continued.reattemptThread !== null) {
    return reattemptDispatchForThreadChange(
      deps,
      args,
      continued.reattemptThread,
      run,
      continued.scopeChanged,
    );
  }

  // --- 2. dispatch --------------------------------------------------------

  if (serverPlaced) {
    const input =
      senderThreadId === null
        ? resolvedPayload.input
        : formatAgentThreadInput({
            input: resolvedPayload.input,
            senderThreadId,
          });
    const steeredTurnId =
      attempt === "join-turn" ? getActiveTurnId(deps, thread.id) : null;
    if (attempt === "join-turn" && steeredTurnId === null) {
      return reattemptDispatchForThreadChange(
        deps,
        args,
        getThread(deps.db, thread.id),
        run,
        false,
      );
    }
    let messageSequence: number;
    try {
      messageSequence = sendServerPlacedThreadMessage(deps, {
        author,
        beforeAppendInTransaction: ({ tx }) => {
          if (getThread(tx, thread.id)?.status !== thread.status) {
            throw new DispatchThreadStatusChangedError();
          }
          if (claimed !== null) {
            consumeClaimedRows(claimed, respectManualStopPause)({ tx });
          }
        },
        execution,
        input,
        originPluginId: args.originPluginId,
        ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
        senderUserId: args.senderUserId,
        steer:
          steeredTurnId === null
            ? null
            : {
                expectedTurnId: steeredTurnId,
                mode:
                  payload.mode === "auto" ||
                  payload.mode === "steer-if-supported"
                    ? "auto"
                    : "steer",
              },
        systemNotice,
        thread,
      });
    } catch (error) {
      if (!(error instanceof DispatchThreadStatusChangedError)) {
        throw error;
      }
      return reattemptDispatchForThreadChange(
        deps,
        args,
        getThread(deps.db, thread.id),
        run,
        false,
      );
    }
    if (claimed !== null) {
      settleQueueRowDispatched({ rows: claimed });
    }
    return { kind: "dispatched", messageSequence };
  }
  try {
    if (firstDispatch) {
      const admission = admitted.value;
      if (admission === null) {
        const current = getThread(deps.db, thread.id);
        return reattemptDispatchForThreadChange(
          deps,
          args,
          current,
          run,
          false,
        );
      }
      args.onTurnRequestCreated?.(admission.turnRequestId);
      await launchAdmittedThread(deps, admission);
      return {
        kind: "dispatched",
        messageSequence: admission.messageSequence,
        turnRequestId: admission.turnRequestId,
      };
    }

    markTurnTraceSpan("dispatch.checkpoint.done");
    const environment = await requireThreadCommandEnvironment(deps, { thread });
    const sent = await sendThreadMessage(deps, {
      environment,
      originPluginId: args.originPluginId,
      payload: resolvedPayload,
      senderUserId: args.senderUserId,
      thread,
      trigger: args.trigger,
      ...(systemNotice !== null ? { systemNotice } : {}),
      onTurnRequestCreated: args.onTurnRequestCreated,
      ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
      ...(args.source.checkDeliveredRetry !== undefined
        ? { checkDeliveredRetry: args.source.checkDeliveredRetry }
        : {}),
      beforeAppendInTransaction: ({ tx }) => {
        const current = getThread(tx, thread.id);
        if (current === null || current.status !== thread.status) {
          throw new DispatchThreadStatusChangedError();
        }
        if (
          current.parentThreadId !== thread.parentThreadId &&
          !isStandaloneBuiltinClearCommand(resolvedPayload.input)
        ) {
          if (
            args.source.kind === "inline" &&
            args.trigger === "user" &&
            args.retryOf === undefined
          ) {
            assertRequestedModelAllowedForCurrentScope(deps, {
              threadId: thread.id,
              model: payload.model,
              providerId: thread.providerId,
              sources: payload.executionInputSources,
              spawnerThreadId: getThreadSpawner(deps.db, thread.id),
            });
          }
          if (claimed !== null && !hasMessageDispatchHooks()) {
            throw createQueuedMessageClaimLostError();
          }
          throw new DispatchThreadScopeChangedError();
        }
        if (claimed !== null) {
          consumeClaimedRows(claimed, respectManualStopPause)({ tx });
        }
      },
    });
    if (claimed !== null) {
      settleQueueRowDispatched({ rows: claimed });
    }
    return {
      kind: "dispatched",
      messageSequence: sent.messageSequence,
      refusal: sent.refusal,
      ...(sent.requestId !== undefined
        ? { turnRequestId: sent.requestId }
        : {}),
    };
  } catch (error) {
    if (
      !(error instanceof DeliveredRetryDetected) ||
      getThread(deps.db, thread.id)?.status !== "active"
    ) {
      releaseWorkspaceForThread(deps, thread);
    }
    if (
      error instanceof DispatchThreadStatusChangedError ||
      error instanceof DispatchThreadScopeChangedError
    ) {
      return reattemptDispatchForThreadChange(
        deps,
        args,
        getThread(deps.db, thread.id),
        run,
        error instanceof DispatchThreadScopeChangedError,
      );
    }
    throw error;
  }
}

class DispatchThreadStatusChangedError extends Error {}
class DispatchThreadScopeChangedError extends Error {}

function futureSendAt(
  sendAt: number | undefined,
  sendNow: boolean,
): number | null {
  return !sendNow && sendAt !== undefined && sendAt > Date.now()
    ? sendAt
    : null;
}

export function reattemptDispatchForThreadChange(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: DispatchAttemptArgs,
  thread: Thread | null,
  run: DispatchAttemptRun,
  scopeChanged = true,
): Promise<DispatchAttemptOutcome> {
  if (thread === null) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  if (run.reattempted) {
    throw new ApiError(
      409,
      scopeChanged ? "thread_scope_changed" : "thread_changed",
      scopeChanged
        ? "Thread scope changed repeatedly while this request was being prepared. Retry the request."
        : "Thread state changed repeatedly while this request was being prepared. Retry the request.",
    );
  }
  return runDispatchAttempt(
    deps,
    { ...args, thread },
    { ...run, reattempted: true },
  );
}

function consumeClaimedRows(
  claimed: readonly ClaimedQueuedThreadMessageRow[],
  respectManualStopPause: boolean,
): SendThreadMessageTransactionPreflight {
  return ({ tx }) => {
    if (
      respectManualStopPause &&
      claimed.some((row) => isQueuedMessageAutoSendPaused(tx, row))
    ) {
      throw createQueuedMessageAutoSendPausedError();
    }
    const consumed = deleteClaimedQueuedThreadMessageBatchInTransaction(tx, {
      queuedMessages: claimed,
    });
    if (!consumed) {
      throw createQueuedMessageClaimLostError();
    }
  };
}

interface AdmitPendingThreadArgs {
  author: DispatchAuthor;
  checkDeliveredRetry: SendThreadMessageTransactionPreflight | undefined;
  originPluginId: string | null;
  claimed: ClaimedQueuedThreadMessageRow[] | null;
  assertExplicitModel: boolean;
  execution: ResolvedThreadExecutionOptions;
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] };
  respectManualStopPause: boolean;
  retryOf: TurnRequestRetryMarker | undefined;
  senderUserId: string | null;
  /** Creation's own record; null on a re-attempt, which reads it back. */
  startContext: PendingThreadStartContext | null;
  thread: Thread;
}

interface PendingThreadAdmission {
  claimedRows: readonly ClaimedQueuedThreadMessageRow[];
  messageSequence: number;
  startingThread: Thread;
  turnRequestId: string;
}

class PendingThreadAdmissionLost extends Error {
  constructor(readonly scopeChanged = false) {
    super("The thread left pending under the attempt");
    this.name = "PendingThreadAdmissionLost";
  }
}

async function admitPendingThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: AdmitPendingThreadArgs,
): Promise<PendingThreadAdmission | null> {
  const startContext =
    args.startContext ?? readPendingThreadStartContext(deps, args.thread.id);
  if (startContext === null) {
    if (getThread(deps.db, args.thread.id)?.status !== "pending") {
      return null;
    }
    throw new ApiError(
      500,
      "internal_error",
      `Thread ${args.thread.id} is pending but has no start context to dispatch`,
    );
  }
  const execution = args.execution;
  const claimedRows = args.claimed ?? [];
  let admission: {
    messageSequence: number;
    startingThread: NonNullable<ReturnType<typeof getThread>>;
    turnRequestId: string;
  };
  try {
    admission = deps.db.transaction(
      (tx) => {
        const currentThread = getThread(tx, args.thread.id);
        if (!currentThread) throw new PendingThreadAdmissionLost();
        if (currentThread.parentThreadId !== args.thread.parentThreadId) {
          if (args.assertExplicitModel) {
            assertRequestedModelAllowedForCurrentScope(deps, {
              threadId: args.thread.id,
              model: args.payload.model,
              providerId: args.thread.providerId,
              sources: args.payload.executionInputSources,
              spawnerThreadId: getThreadSpawner(deps.db, args.thread.id),
            });
          }
          throw new PendingThreadAdmissionLost(true);
        }
        args.checkDeliveredRetry?.({ tx });
        if (args.claimed !== null && args.claimed.length > 0) {
          consumeClaimedRows(args.claimed, args.respectManualStopPause)({ tx });
        }
        const prepared = runThreadLifecycleInTransaction(
          { db: tx, hub: deps.hub, logger: deps.logger },
          args.thread.id,
          { type: "provisioning.started" },
        );
        if (prepared.refusal !== null) {
          throw new PendingThreadAdmissionLost();
        }
        const starting = getThread(tx, args.thread.id);
        if (starting === null) throw new PendingThreadAdmissionLost();
        const provisionContext = requestThreadProvision(deps, {
          author: args.author,
          thread: starting,
          environmentIntent: startContext.environmentIntent,
          execution,
          fork: startContext.fork,
          input: args.payload.input,
          originPluginId: args.originPluginId,
          ...(startContext.providerInput === undefined
            ? {}
            : { providerInput: startContext.providerInput }),
          ...(args.retryOf !== undefined ? { retryOf: args.retryOf } : {}),
          senderUserId: args.senderUserId,
          startedOnBehalfOf: startContext.startedOnBehalfOf,
          titleProvided: startContext.titleProvided,
        });
        return {
          startingThread: starting,
          messageSequence: provisionContext.messageSequence,
          turnRequestId: provisionContext.context.request.clientRequestId,
        };
      },
      { behavior: "immediate" },
    );
  } catch (error) {
    if (!(error instanceof PendingThreadAdmissionLost)) {
      throw error;
    }
    deps.logger.warn(
      { threadId: args.thread.id, status: args.thread.status },
      "A cleared first dispatch could not move its thread out of pending",
    );
    if (error.scopeChanged) {
      throw new DispatchThreadScopeChangedError();
    }
    return null;
  }
  const { startingThread, turnRequestId } = admission;
  deps.hub.notifyThread(
    startingThread.id,
    ["status-changed"],
    buildThreadStatusChangeMetadata(deps, startingThread),
  );
  return {
    claimedRows,
    messageSequence: admission.messageSequence,
    startingThread,
    turnRequestId,
  };
}

async function launchAdmittedThread(
  deps: LoggedPendingInteractionWorkSessionDeps,
  admission: PendingThreadAdmission,
): Promise<void> {
  const { claimedRows, startingThread } = admission;
  settleQueueRowDispatched({ rows: claimedRows });
  scheduleThreadProvisioningAdvance(deps, startingThread.id);
}

function resolveExecutionIntoPayload(
  payload: SendMessageRequest & { inputGroups?: PromptInput[][] },
  execution: ResolvedThreadExecutionOptions,
): SendMessageRequest & { inputGroups?: PromptInput[][] } {
  return {
    ...payload,
    model: payload.model,
    reasoningLevel: execution.reasoningLevel,
    serviceTier: execution.serviceTier,
    permissionMode: execution.permissionMode,
    executionInputSources: payload.executionInputSources,
  };
}

export function assertThreadCanCompact(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "providerRegistry">,
  thread: Thread,
): void {
  ensureThreadIsWritable(thread);
  if (!deps.providerRegistry.supportsManualCompaction(thread.providerId)) {
    throw new ApiError(
      409,
      "invalid_request",
      `Provider "${thread.providerId}" does not support manual context compaction`,
    );
  }
  if (thread.status !== "idle" && thread.status !== "error") {
    throw new ApiError(
      409,
      "invalid_request",
      "Context can only be compacted while the thread is idle or errored",
    );
  }
}

export async function compactThreadContext(
  deps: LoggedPendingInteractionWorkSessionDeps,
  thread: Thread,
  senderUserId: string | null,
): Promise<void> {
  assertThreadCanCompact(deps, thread);
  if (isServerPlacedProvider(deps, thread.providerId)) {
    const input = createStandaloneBuiltinCompactCommandInput();
    sendServerPlacedThreadMessage(deps, {
      author: { initiator: "user", senderThreadId: null },
      beforeAppendInTransaction: ({ tx }) => {
        if (getThread(tx, thread.id)?.status !== thread.status) {
          throw new ApiError(
            409,
            "invalid_request",
            "Context can only be compacted while the thread is idle or errored",
          );
        }
      },
      execution: await buildExecutionOptions(deps, {}, { threadId: thread.id }),
      input,
      originPluginId: null,
      senderUserId,
      steer: null,
      systemNotice: null,
      thread,
    });
    return;
  }
  const environment = await requireThreadCommandEnvironment(deps, { thread });
  await attemptDispatch(deps, {
    thread,
    payload: {
      input: createStandaloneBuiltinCompactCommandInput(),
      mode: "start",
    },
    source: { kind: "operation", environment },
    queuePayload: { kind: "inline" },
    pluginSubmission: null,
    systemNotice: null,
    origin: null,
    originPluginId: null,
    senderUserId,
    startedOnBehalfOf: null,
    trigger: "user",
  });
}
