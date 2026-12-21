import {
  moveQueuedThreadMessageToFrontInTransaction,
  clearQueuedMessageDispatchRetry,
  clearQueuedThreadMessageWaitingOn,
  createQueuedThreadMessageInTransaction,
  getThread,
  requeueClaimedQueuedThreadMessages,
  type ClaimedQueuedThreadMessageRow,
  type DbConnection,
  type DbNotifier,
  type DbQueryConnection,
  type QueuedThreadMessageRow,
} from "@bb/db";
import type {
  PromptInput,
  QueuedMessageDeliveryMode,
  QueuedMessagePayload,
  QueuedMessageSystemNotice,
  QueuedMessageWaitingOn,
  ResolvedThreadExecutionOptions,
  StartedOnBehalfOf,
  Thread,
  ThreadCreateOrigin,
  ThreadQueuedMessage,
} from "@bb/domain";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import {
  applyPreparedThreadModelOverrideRecovery,
  type PreparedThreadModelOverrideRecovery,
} from "./thread-execution-override.js";
import { ApiError } from "../../errors.js";
import {
  emitPluginMessageDispatched,
  emitPluginMessageQueued,
} from "../plugins/plugin-thread-events.js";
import { toThreadQueuedMessage } from "./thread-queued-messages.js";
import { assertThreadHostAcceptsWork } from "./thread-host-admission.js";
import { ensureThreadQueueIsWritable } from "./thread-send.js";

type QueueWaitDeps = {
  db: DbQueryConnection;
  hub: DbNotifier;
  providerRegistry: ProviderRegistryService;
};

export const QUEUED_MESSAGE_CLAIM_LOST_CODE = "queued_message_claim_lost";
export const QUEUED_MESSAGE_AUTO_SEND_PAUSED_CODE =
  "queued_message_auto_send_paused";

export class ThreadQueueScopeChangedError extends Error {}

export function createQueuedMessageClaimLostError(): ApiError {
  return new ApiError(
    409,
    QUEUED_MESSAGE_CLAIM_LOST_CODE,
    "Queued message claim expired before it could be sent",
  );
}

export function createQueuedMessageAutoSendPausedError(): ApiError {
  return new ApiError(
    409,
    QUEUED_MESSAGE_AUTO_SEND_PAUSED_CODE,
    "Queued message auto-send was paused by a manual stop",
  );
}

export interface SettleQueueRowArgs {
  rows: readonly QueuedThreadMessageRow[];
}

export interface QueuedDispatchMessage {
  input: PromptInput[];
  execution: ResolvedThreadExecutionOptions;
  senderThreadId: string | null;
  /**
   * The provenance of the dispatch being queued, written onto the row so the
   * drain re-decides on what the first attempt saw rather than on null.
   */
  origin: ThreadCreateOrigin | null;
  originPluginId: string | null;
  senderUserId?: string | null;
  requestedBy: StartedOnBehalfOf | null;
  payload: QueuedMessagePayload;
  systemNotice: QueuedMessageSystemNotice | null;
  deliveryMode: QueuedMessageDeliveryMode;
  resendOfClientRequestId?: string | null;
  overrideRecovery?: PreparedThreadModelOverrideRecovery | null;
  requestedModel?: string;
  executionInputSources?: QueuedThreadMessageRow["executionInputSources"];
  compactFirst?: boolean;
}

export interface RecordQueuedMessageWaitArgs {
  thread: Thread;
  message: QueuedDispatchMessage;
  placement: "back" | "front";
  waitingOn: QueuedMessageWaitingOn;
  /**
   * The sender's time, while it is still ahead. Passed every time the wait is
   * written rather than left alone, because writing a wait is a fresh
   * statement of when this row may run. Only the sender's time lives here, so
   * whatever the row waits on, it never dispatches before it.
   */
  sendAt: number | null;
  recheckAt?: number | null;
  /**
   * Rows already claimed from the queue that this call is RETURNING rather
   * than creating. Present on every drain re-attempt; absent when an inline
   * send is queued for the first time.
   */
  claimed: readonly ClaimedQueuedThreadMessageRow[] | null;
  requireThreadStatus?: Thread["status"];
}

export function recordQueuedMessageWait(
  deps: QueueWaitDeps,
  args: RecordQueuedMessageWaitArgs,
): ThreadQueuedMessage | null {
  const claimed = args.claimed ?? [];
  const leadClaim = claimed[0];
  let rows: QueuedThreadMessageRow[];

  if (leadClaim === undefined) {
    const queued = deps.db.transaction(
      (tx) => {
        const currentThread = getThread(tx, args.thread.id);
        if (!currentThread) {
          throw new ApiError(404, "thread_not_found", "Thread not found");
        }
        ensureThreadQueueIsWritable(currentThread);
        assertThreadHostAcceptsWork(tx, args.thread);
        if (currentThread.parentThreadId !== args.thread.parentThreadId) {
          throw new ThreadQueueScopeChangedError();
        }
        if (
          args.requireThreadStatus !== undefined &&
          currentThread.status !== args.requireThreadStatus
        ) {
          throw new ThreadQueueScopeChangedError();
        }
        applyPreparedThreadModelOverrideRecovery(
          tx,
          deps.providerRegistry,
          currentThread,
          args.message.overrideRecovery ?? null,
        );
        const created = createQueuedThreadMessageInTransaction(tx, {
          threadId: args.thread.id,
          content: args.message.input,
          senderThreadId: args.message.senderThreadId,
          senderUserId: args.message.senderUserId ?? null,
          origin: args.message.origin,
          originPluginId: args.message.originPluginId,
          requestedBy: args.message.requestedBy,
          model: args.message.execution.model,
          reasoningLevel: args.message.execution.reasoningLevel,
          permissionMode: args.message.execution.permissionMode,
          serviceTier: args.message.execution.serviceTier,
          waitingOn: args.waitingOn,
          sendAt: args.sendAt,
          ...(args.recheckAt == null ? {} : { recheckAt: args.recheckAt }),
          payload: args.message.payload,
          systemNotice: args.message.systemNotice,
          deliveryMode: args.message.deliveryMode,
          resendOfClientRequestId: args.message.resendOfClientRequestId ?? null,
          executionInputSources: args.message.executionInputSources ?? {},
          compactFirst: args.message.compactFirst ?? false,
        });
        return args.placement === "front"
          ? moveQueuedThreadMessageToFrontInTransaction(tx, created)
          : created;
      },
      { behavior: "immediate" },
    );
    rows = [queued];
  } else {
    rows = requeueClaimedQueuedThreadMessages(deps.db, deps.hub, {
      claims: claimed.map((claim) => ({
        id: claim.id,
        claimToken: claim.claimToken,
      })),
      threadId: args.thread.id,
      waitingOn: args.waitingOn,
      sendAt: args.sendAt,
      recheckAt: args.recheckAt ?? null,
      compactFirstDone: !(args.message.compactFirst ?? false),
    });
  }

  const entries = rows.map(toThreadQueuedMessage);
  const entry = entries[0];
  if (entry === undefined) {
    // The claim no longer holds: the row was deleted under the drain, or a
    // stale-claim sweep reclaimed it. Either way there is no row left to queue.
    return null;
  }
  for (const queued of entries) emitPluginMessageQueued(queued);
  deps.hub.notifyThread(args.thread.id, ["queue-changed"]);
  return entry;
}

export function settleQueueRowDispatched(args: SettleQueueRowArgs): void {
  for (const row of args.rows) {
    emitPluginMessageDispatched(toThreadQueuedMessage(row));
  }
}

export function clearQueuedMessageWait(
  deps: { db: DbConnection; hub: DbNotifier },
  args: { queuedMessageId: string; threadId: string },
): QueuedThreadMessageRow | null {
  const row = clearQueuedThreadMessageWaitingOn(deps.db, deps.hub, {
    id: args.queuedMessageId,
    threadId: args.threadId,
  });
  if (row !== null) {
    clearQueuedMessageDispatchRetry(deps.db, row.id);
  }
  return row;
}
