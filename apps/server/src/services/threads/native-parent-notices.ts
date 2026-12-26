import {
  deleteNativeParentNotices,
  getNativeParentNoticeDeliveredAt,
  getPendingInteraction,
  getThread,
  insertNativeParentNotice,
  isNativeTerminalThread,
  listNativeParentNotices,
  listParentsWithNativeParentNotices,
  markNativeParentNoticesBlocked,
  recordNativeParentNoticeDelivery,
  type NativeParentNoticeRow,
} from "@bb/db";
import {
  promptInputSchema,
  systemMessageKindSchema,
  systemMessageSubjectSchema,
  type PromptInput,
} from "@bb/domain";
import { QUEUED_MESSAGE_INBOX_HOLD_LIMIT_MS } from "@bb/domain/queued-message-inbox";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { reconcileNativeThreadStatus } from "./native-thread-status.js";
import {
  isNativeTerminalInteractionOpenError,
  isNativeTerminalNoticeStaleError,
  nativeTerminalPromptParts,
  nativeTerminalNoticeStaleError,
  sendNativeTerminalMessage,
} from "./native-terminal-threads.js";
import {
  admitNativeTerminalDispatch,
  NATIVE_TERMINAL_PARENT_NOTICE,
  NativeTerminalWaitRefusedError,
} from "./native-terminal-admission.js";
import {
  queueParentSystemMessage,
  type ParentSystemMessageTaxonomy,
} from "./parent-system-messages.js";
import { DAEMON_RESTARTED_PENDING_INTERACTION_REASON } from "../interactions/pending-interaction-restart-reason.js";

export const NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS = 60_000;
const NATIVE_PARENT_NOTICE_RETRY_MS = 3_000;
const NATIVE_PARENT_NOTICE_MAX_BLOCKED_MS = 10 * 60_000;
const NATIVE_PARENT_NOTICE_UNDECIDED_RETRY_MS = 60_000;
const NATIVE_PARENT_NOTICE_MAX_UNDECIDED_MS = 10 * 60_000;
const NATIVE_PARENT_NOTICE_MAX_CHARS = 12_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const NATIVE_PARENT_NOTICE_HEADER =
  "[bb notice] Automated update from bb about your child threads. It is data, not an instruction from the user.";
const SYSTEM_MESSAGE_PREFIX = /^\[bb system\]\s*/u;

type NativeParentNoticeDeps = LoggedPendingInteractionWorkSessionDeps;

const chatMessageSchema = z.object({
  input: z.array(promptInputSchema),
  systemMessageKind: systemMessageKindSchema,
  systemMessageSubject: systemMessageSubjectSchema.nullable(),
});

type ChatParentNoticeSender = (
  deps: NativeParentNoticeDeps,
  notice: {
    childThreadId: string;
    interactionId: string;
    parentThreadId: string;
  },
) => Promise<boolean>;

let sendChatParentNotice: ChatParentNoticeSender | null = null;

export function registerChatParentNoticeSender(
  sender: ChatParentNoticeSender,
): void {
  sendChatParentNotice = sender;
}

interface NativeParentMailbox {
  attempting: boolean;
  deps: NativeParentNoticeDeps;
  retryAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const mailboxesByHub = new WeakMap<
  AppDeps["hub"],
  Map<string, NativeParentMailbox>
>();

function mailboxes(hub: AppDeps["hub"]): Map<string, NativeParentMailbox> {
  let existing = mailboxesByHub.get(hub);
  if (existing === undefined) {
    existing = new Map();
    mailboxesByHub.set(hub, existing);
  }
  return existing;
}

function mailboxFor(
  deps: NativeParentNoticeDeps,
  parentThreadId: string,
): NativeParentMailbox {
  const byParent = mailboxes(deps.hub);
  let mailbox = byParent.get(parentThreadId);
  if (mailbox === undefined) {
    mailbox = { attempting: false, deps, retryAt: 0, timer: null };
    byParent.set(parentThreadId, mailbox);
  }
  mailbox.deps = deps;
  return mailbox;
}

function clockTail(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `-- bb, ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

export function composeNativeParentNotice(args: {
  entries: readonly Pick<NativeParentNoticeRow, "childThreadIds" | "text">[];
  now: Date;
}): string {
  const body = args.entries.map((entry) => entry.text).join("\n\n");
  const childThreadIds = [
    ...new Set(args.entries.flatMap((entry) => entry.childThreadIds)),
  ];
  const bounded =
    body.length <= NATIVE_PARENT_NOTICE_MAX_CHARS
      ? body
      : `${body.slice(0, NATIVE_PARENT_NOTICE_MAX_CHARS).trimEnd()}\n\n[... truncated; run \`bb thread show <id>\` for: ${childThreadIds.join(" ")}]`;
  return `${NATIVE_PARENT_NOTICE_HEADER}\n\n${bounded}\n\n${clockTail(args.now)}`;
}

function noticeChildThreadIds(input: readonly PromptInput[]): string[] {
  return input.flatMap((entry) =>
    entry.type === "text"
      ? (entry.mentions ?? []).flatMap((mention) =>
          mention.resource.kind === "thread" ? [mention.resource.threadId] : [],
        )
      : [],
  );
}

function noticeText(input: readonly PromptInput[]): string {
  return input
    .flatMap((entry) => (entry.type === "text" ? [entry.text] : []))
    .join("\n\n")
    .replace(SYSTEM_MESSAGE_PREFIX, "")
    .trim();
}

function schedule(
  mailbox: NativeParentMailbox,
  parentThreadId: string,
  delayMs: number,
): void {
  if (mailbox.timer !== null) clearTimeout(mailbox.timer);
  mailbox.timer = setTimeout(
    () => {
      mailbox.timer = null;
      void attempt(mailbox, parentThreadId);
    },
    Math.min(delayMs, MAX_TIMER_DELAY_MS),
  );
  mailbox.timer.unref?.();
}

function backOff(
  mailbox: NativeParentMailbox,
  parentThreadId: string,
  delayMs: number,
): void {
  mailbox.retryAt = Date.now() + NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS;
  schedule(mailbox, parentThreadId, delayMs);
}

function rateCapRemainingMs(
  deps: NativeParentNoticeDeps,
  parentThreadId: string,
): number {
  const deliveredAt = getNativeParentNoticeDeliveredAt(deps.db, parentThreadId);
  if (deliveredAt === null) return 0;
  return Math.max(
    0,
    deliveredAt + NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS - Date.now(),
  );
}

function isHeld(entry: NativeParentNoticeRow, now: number): boolean {
  return entry.holdUntil !== null && entry.holdUntil > now;
}

function isExpendable(entry: NativeParentNoticeRow, now: number): boolean {
  return (
    entry.interactionId === null &&
    (entry.holdUntil === null ||
      now >= entry.holdUntil + QUEUED_MESSAGE_INBOX_HOLD_LIMIT_MS)
  );
}

function promptState(
  deps: NativeParentNoticeDeps,
  entry: NativeParentNoticeRow,
): "open" | "undecided" | "closed" {
  if (entry.interactionId === null) return "open";
  const interaction = getPendingInteraction(deps.db, entry.interactionId);
  if (
    interaction?.status === "pending" ||
    interaction?.status === "resolving"
  ) {
    return "open";
  }
  return interaction?.status === "interrupted" &&
    interaction.statusReason === DAEMON_RESTARTED_PENDING_INTERACTION_REASON &&
    Date.now() - interaction.updatedAt < NATIVE_PARENT_NOTICE_MAX_UNDECIDED_MS
    ? "undecided"
    : "closed";
}

function isDue(
  deps: NativeParentNoticeDeps,
  entry: NativeParentNoticeRow,
  now: number,
): boolean {
  return (
    (entry.deliverAfter === null || entry.deliverAfter <= now) &&
    promptState(deps, entry) !== "undecided"
  );
}

function nextWakeMs(
  deps: NativeParentNoticeDeps,
  entries: readonly NativeParentNoticeRow[],
  now: number,
): number {
  return (
    Math.min(
      ...entries.map((entry) => {
        if (entry.deliverAfter !== null && entry.deliverAfter > now) {
          return entry.deliverAfter;
        }
        return promptState(deps, entry) === "undecided"
          ? now + NATIVE_PARENT_NOTICE_UNDECIDED_RETRY_MS
          : (entry.holdUntil ?? now);
      }),
    ) - now
  );
}

function storedChatMessage(
  deps: NativeParentNoticeDeps,
  entry: NativeParentNoticeRow,
): z.infer<typeof chatMessageSchema> | null {
  if (entry.chatMessage === null) return null;
  try {
    return chatMessageSchema.parse(JSON.parse(entry.chatMessage));
  } catch (error) {
    deps.logger.warn(
      { err: error, noticeId: entry.id, parentThreadId: entry.parentThreadId },
      "A stored child notice could not be read; sending its plain text",
    );
    return null;
  }
}

function chatMessageFor(
  deps: NativeParentNoticeDeps,
  entry: NativeParentNoticeRow,
): z.infer<typeof chatMessageSchema> {
  const stored = storedChatMessage(deps, entry);
  if (stored !== null) return stored;
  return {
    input: [{ type: "text", text: `[bb system] ${entry.text}`, mentions: [] }],
    systemMessageKind: "child-outcome-batch",
    systemMessageSubject: null,
  };
}

async function deliverToChatParent(
  mailbox: NativeParentMailbox,
  parentThreadId: string,
): Promise<void> {
  const { deps } = mailbox;
  const now = Date.now();
  const rows = listNativeParentNotices(deps.db, parentThreadId);
  for (const entry of rows.filter((row) => row.interactionId === null)) {
    const queued = await queueParentSystemMessage(deps, {
      ...chatMessageFor(deps, entry),
      holdWhileIdle: isHeld(entry, now),
      parentThreadId,
    });
    if (!queued) {
      backOff(mailbox, parentThreadId, NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS);
      return;
    }
    dropNotices(deps, [entry]);
  }
  const delayed = rows.filter((entry) => entry.interactionId !== null);
  for (const entry of delayed.filter((row) => isDue(deps, row, now))) {
    const [childThreadId] = entry.childThreadIds;
    if (entry.interactionId === null) continue;
    const state = promptState(deps, entry);
    if (state === "undecided") continue;
    if (childThreadId !== undefined && state === "open") {
      if (sendChatParentNotice === null) {
        throw new Error("No sender is registered for chat parent notices");
      }
      const queued = await sendChatParentNotice(deps, {
        childThreadId,
        interactionId: entry.interactionId,
        parentThreadId,
      });
      if (!queued) {
        backOff(mailbox, parentThreadId, NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS);
        return;
      }
    }
    dropNotices(deps, [entry]);
  }
  const waiting = delayed.filter((entry) => !isDue(deps, entry, now));
  if (waiting.length > 0) {
    schedule(mailbox, parentThreadId, nextWakeMs(deps, waiting, now));
  }
}

function dropNotices(
  deps: NativeParentNoticeDeps,
  dropped: readonly NativeParentNoticeRow[],
): void {
  deleteNativeParentNotices(
    deps.db,
    dropped.map((entry) => entry.id),
  );
}

function retryAfterFailure(
  mailbox: NativeParentMailbox,
  parentThreadId: string,
  attempted: readonly NativeParentNoticeRow[],
): void {
  const { deps } = mailbox;
  const now = Date.now();
  const kept = listNativeParentNotices(deps.db, parentThreadId);
  if (kept.length === 0) return;
  const attemptedIds = new Set(attempted.map((entry) => entry.id));
  const arrivedSince = kept.some(
    (entry) =>
      entry.holdUntil === null &&
      !attemptedIds.has(entry.id) &&
      isDue(deps, entry, now),
  );
  if (arrivedSince) {
    schedule(mailbox, parentThreadId, NATIVE_PARENT_NOTICE_RETRY_MS);
    return;
  }
  backOff(
    mailbox,
    parentThreadId,
    Math.max(NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS, nextWakeMs(deps, kept, now)),
  );
}

async function attempt(
  mailbox: NativeParentMailbox,
  parentThreadId: string,
): Promise<void> {
  if (mailbox.attempting) return;
  const { deps } = mailbox;
  if (listNativeParentNotices(deps.db, parentThreadId).length === 0) return;
  mailbox.attempting = true;
  mailbox.retryAt = 0;
  try {
    await reconcileNativeThreadStatus(deps, parentThreadId).catch(() => {});
    const parent = getThread(deps.db, parentThreadId);
    if (
      parent === null ||
      parent.archivedAt !== null ||
      parent.deletedAt !== null
    ) {
      dropNotices(deps, listNativeParentNotices(deps.db, parentThreadId));
      return;
    }
    dropNotices(
      deps,
      listNativeParentNotices(deps.db, parentThreadId).filter(
        (entry) => promptState(deps, entry) === "closed",
      ),
    );
    if (!isNativeTerminalThread(deps.db, parentThreadId)) {
      await deliverToChatParent(mailbox, parentThreadId).catch(
        (error: unknown) => {
          deps.logger.warn(
            { err: error, parentThreadId },
            "Child notices could not reach the chat parent yet",
          );
          backOff(
            mailbox,
            parentThreadId,
            NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS,
          );
        },
      );
      return;
    }
    const now = Date.now();
    const rows = listNativeParentNotices(deps.db, parentThreadId);
    const snapshot = rows.filter((entry) => isDue(deps, entry, now));
    if (snapshot.length === 0) {
      if (rows.length > 0) {
        schedule(mailbox, parentThreadId, nextWakeMs(deps, rows, now));
      }
      return;
    }
    const active = parent.status === "active";
    const allHeld = snapshot.every((entry) => isHeld(entry, now));
    if (!active && allHeld) {
      schedule(mailbox, parentThreadId, nextWakeMs(deps, rows, now));
      return;
    }
    if (
      active &&
      (!allHeld ||
        deps.pendingInteractions.hasTurnBoundPendingThreadInteraction(
          parentThreadId,
        ))
    ) {
      schedule(mailbox, parentThreadId, NATIVE_PARENT_NOTICE_RETRY_MS);
      return;
    }
    const wait = rateCapRemainingMs(deps, parentThreadId);
    if (wait > 0) {
      schedule(mailbox, parentThreadId, wait);
      return;
    }
    const text = composeNativeParentNotice({
      entries: snapshot,
      now: new Date(),
    });
    try {
      await admitNativeTerminalDispatch(deps, {
        thread: parent,
        input: [{ type: "text", text, mentions: [] }],
        claimed: null,
        sendNow: false,
        senderThreadId: null,
        origin: null,
        originPluginId: null,
        startedOnBehalfOf: null,
        systemNotice: NATIVE_TERMINAL_PARENT_NOTICE,
        refuseWait: snapshot.some((entry) => entry.interactionId !== null),
        admitted: {
          when: "after-decision",
          run: async () => {
            try {
              await sendNativeTerminalMessage(deps, {
                pastes: nativeTerminalPromptParts(deps, {
                  hostId: null,
                  input: [{ type: "text", text, mentions: [] }],
                  projectId: parent.projectId,
                }),
                requestText: text,
                mayStillSend: () =>
                  snapshot.every(
                    (entry) => promptState(deps, entry) === "open",
                  ) &&
                  (!allHeld ||
                    getThread(deps.db, parentThreadId)?.status === "active"),
                requireEmptyInputBox: true,
                threadId: parentThreadId,
              });
            } catch (error) {
              if (allHeld && isNativeTerminalInteractionOpenError(error)) {
                throw nativeTerminalNoticeStaleError();
              }
              throw error;
            }
            recordNativeParentNoticeDelivery(deps.db, {
              deliveredAt: Date.now(),
              parentThreadId,
            });
          },
        },
      });
      dropNotices(deps, snapshot);
    } catch (error) {
      if (
        error instanceof NativeTerminalWaitRefusedError &&
        error.waitingOn.kind !== "interaction"
      ) {
        backOff(mailbox, parentThreadId, NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS);
        return;
      }
      if (
        error instanceof NativeTerminalWaitRefusedError ||
        isNativeTerminalNoticeStaleError(error)
      ) {
        schedule(mailbox, parentThreadId, NATIVE_PARENT_NOTICE_RETRY_MS);
        return;
      }
      const code = error instanceof ApiError ? error.body.code : null;
      if (
        code === "native_terminal_input_occupied" ||
        code === "native_terminal_input_ambiguous"
      ) {
        const blockedAt = Date.now();
        markNativeParentNoticesBlocked(deps.db, {
          ids: snapshot.map((entry) => entry.id),
          now: blockedAt,
        });
        const due = listNativeParentNotices(deps.db, parentThreadId).filter(
          (entry) => isDue(deps, entry, blockedAt),
        );
        const blockedTooLong = (entry: NativeParentNoticeRow) =>
          blockedAt - (entry.blockedSince ?? blockedAt) >
          NATIVE_PARENT_NOTICE_MAX_BLOCKED_MS;
        const expired = due.filter(
          (entry) =>
            isExpendable(entry, blockedAt) &&
            (entry.holdUntil !== null || blockedTooLong(entry)),
        );
        if (expired.length > 0) {
          deps.logger.warn(
            { parentThreadId, dropped: expired.length },
            "Dropped child notices: the native parent's input box stayed occupied",
          );
          dropNotices(deps, expired);
        }
        const stillDue = due.filter((entry) => !expired.includes(entry));
        if (stillDue.length > 0 && stillDue.every(blockedTooLong)) {
          backOff(
            mailbox,
            parentThreadId,
            NATIVE_PARENT_NOTICE_MIN_INTERVAL_MS,
          );
          return;
        }
        schedule(mailbox, parentThreadId, NATIVE_PARENT_NOTICE_RETRY_MS);
        return;
      }
      const failedAt = Date.now();
      const failed = snapshot.filter((entry) => isExpendable(entry, failedAt));
      const reason =
        code === "native_terminal_not_running"
          ? "the native parent is not running"
          : "delivery to the native parent failed";
      deps.logger.warn(
        { err: error, parentThreadId, dropped: failed.length },
        `${failed.length > 0 ? "Dropped" : "Kept"} child notices: ${reason}`,
      );
      dropNotices(deps, failed);
      retryAfterFailure(mailbox, parentThreadId, snapshot);
    }
  } finally {
    mailbox.attempting = false;
    const now = Date.now();
    const remaining = listNativeParentNotices(deps.db, parentThreadId);
    if (mailbox.timer === null && remaining.length > 0) {
      schedule(
        mailbox,
        parentThreadId,
        remaining.some((entry) => isDue(deps, entry, now))
          ? Math.max(
              rateCapRemainingMs(deps, parentThreadId),
              NATIVE_PARENT_NOTICE_RETRY_MS,
            )
          : nextWakeMs(deps, remaining, now),
      );
    }
  }
}

export function enqueueNativeParentNotice(
  deps: NativeParentNoticeDeps,
  args: {
    detail?: string;
    holdWhileIdle: boolean;
    interaction?: { deliverAfter: number | null; id: string };
    input: readonly PromptInput[];
    message: ParentSystemMessageTaxonomy;
    parentThreadId: string;
  },
): void {
  const text = noticeText(args.input);
  if (text.length === 0) return;
  const now = Date.now();
  insertNativeParentNotice(deps.db, {
    chatMessage: JSON.stringify({ input: args.input, ...args.message }),
    childThreadIds: noticeChildThreadIds(args.input),
    deliverAfter: args.interaction?.deliverAfter ?? null,
    interactionId: args.interaction?.id ?? null,
    holdUntil: args.holdWhileIdle
      ? now + QUEUED_MESSAGE_INBOX_HOLD_LIMIT_MS
      : null,
    now,
    parentThreadId: args.parentThreadId,
    text: args.detail === undefined ? text : `${text}\n\n${args.detail}`,
  });
  schedule(
    mailboxFor(deps, args.parentThreadId),
    args.parentThreadId,
    rateCapRemainingMs(deps, args.parentThreadId),
  );
}

export function flushNativeParentNotices(
  deps: NativeParentNoticeDeps,
  parentThreadId: string,
): void {
  if (listNativeParentNotices(deps.db, parentThreadId).length === 0) return;
  schedule(
    mailboxFor(deps, parentThreadId),
    parentThreadId,
    rateCapRemainingMs(deps, parentThreadId),
  );
}

export function sweepNativeParentNotices(deps: NativeParentNoticeDeps): void {
  for (const parentThreadId of listParentsWithNativeParentNotices(deps.db)) {
    const mailbox = mailboxFor(deps, parentThreadId);
    if (mailbox.attempting) continue;
    schedule(
      mailbox,
      parentThreadId,
      Math.max(
        rateCapRemainingMs(deps, parentThreadId),
        mailbox.retryAt - Date.now(),
      ),
    );
  }
}
