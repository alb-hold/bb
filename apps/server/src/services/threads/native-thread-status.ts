import { Buffer } from "node:buffer";
import {
  getEnvironment,
  getNativeTerminalThread,
  getThread,
  listNativeTerminalThreadsNeedingStatusCheck,
  listStoredEventRows,
  settleNativeTerminalSessionStart,
  stampNativeTerminalTranscriptEvidence,
  type NativeTerminalThreadRecord,
} from "@bb/db";
import {
  NATIVE_TERMINAL_ACTIVITY_FRESH_FOR_MS,
  classifyNativeTranscriptRecord,
  isActiveTerminalSessionStatus,
  readNativeTranscriptRecordTimestamp,
} from "@bb/domain";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import { applyLoggedThreadLifecycleEvent } from "./lifecycle-outcome.js";
import {
  isNativeTerminalRebindInFlight,
  readRecordTerminal,
} from "./native-terminal-threads.js";
import { interruptActiveThreadsForHost } from "./thread-lifecycle.js";
import { getActiveTurnId } from "./thread-events.js";
import { buildThreadStatusChangeMetadata } from "./thread-runtime-display.js";

type NativeThreadStatusDeps = LoggedPendingInteractionWorkSessionDeps;

type NativeTerminalLiveness = "live" | "dead" | "recovering";

const nativeStatusReads = new WeakMap<object, Map<string, number>>();
const NATIVE_STATUS_READ_CACHE_MS = 4_000;
const NATIVE_STATUS_CACHE_LIMIT = 512;
const NATIVE_STATUS_SWEEP_LIMIT = 64;
const NATIVE_STATUS_SWEEP_CONCURRENCY = 8;

function classifyNativeTerminalLiveness(
  deps: NativeThreadStatusDeps,
  native: NativeTerminalThreadRecord,
): NativeTerminalLiveness {
  if (native.terminalSessionId === null) return "live";
  const terminal = readRecordTerminal(deps, native);
  if (terminal === null) return "dead";
  if (isActiveTerminalSessionStatus(terminal.status)) return "live";
  if (terminal.status === "disconnected") return "recovering";
  return terminal.closeReason === "daemon-disconnect" ||
    terminal.closeReason === "thread-archived"
    ? "recovering"
    : "dead";
}

function settleThreadWithDeadTerminal(
  deps: NativeThreadStatusDeps,
  threadId: string,
): void {
  const thread = getThread(deps.db, threadId);
  if (
    thread === null ||
    (thread.status !== "active" && thread.status !== "idle") ||
    thread.environmentId === null
  )
    return;
  const environment = getEnvironment(deps.db, thread.environmentId);
  if (environment === null) return;
  deps.logger.info(
    { hostId: environment.hostId, threadId },
    "Settling a native terminal thread whose terminal exited",
  );
  if (thread.status === "idle") {
    applyLoggedThreadLifecycleEvent(deps, {
      event: { type: "session.lost" },
      threadId,
    });
    return;
  }
  interruptActiveThreadsForHost(deps, {
    hostId: environment.hostId,
    includeStopping: false,
    onlyThreadIds: new Set([threadId]),
    reason: "host-daemon-restarted",
  });
}

function terminalExitedUnsuccessfully(
  deps: NativeThreadStatusDeps,
  native: NativeTerminalThreadRecord,
): boolean {
  const terminal = readRecordTerminal(deps, native);
  return (
    terminal !== null &&
    terminal.status === "exited" &&
    terminal.closeReason === "process-exit" &&
    terminal.exitCode !== 0
  );
}

function nativeStatusReadStates(deps: NativeThreadStatusDeps) {
  let states = nativeStatusReads.get(deps.hub);
  if (states === undefined) {
    states = new Map<string, number>();
    nativeStatusReads.set(deps.hub, states);
  }
  return states;
}

export async function reconcileNativeThreadStatus(
  deps: NativeThreadStatusDeps,
  threadId: string,
): Promise<void> {
  const thread = getThread(deps.db, threadId);
  if (
    thread === null ||
    (thread.status !== "active" &&
      thread.status !== "idle" &&
      thread.status !== "error")
  )
    return;
  const native = getNativeTerminalThread(deps.db, threadId);
  if (native === null || native.providerId !== thread.providerId) return;
  const liveness = classifyNativeTerminalLiveness(deps, native);
  if (liveness === "dead") {
    if (
      !isNativeTerminalRebindInFlight(threadId) &&
      (thread.status === "active" || terminalExitedUnsuccessfully(deps, native))
    ) {
      settleThreadWithDeadTerminal(deps, threadId);
    }
    return;
  }
  if (liveness === "recovering") return;
  const now = Date.now();
  if (
    !native.awaitingSessionStart &&
    native.lastEvidenceAt !== null &&
    now >= native.lastEvidenceAt &&
    now - native.lastEvidenceAt <= NATIVE_TERMINAL_ACTIVITY_FRESH_FOR_MS
  )
    return;
  const states = nativeStatusReadStates(deps);
  const cachedAt = states.get(threadId);
  if (cachedAt !== undefined && now - cachedAt < NATIVE_STATUS_READ_CACHE_MS)
    return;
  if (states.size >= NATIVE_STATUS_CACHE_LIMIT) {
    const oldestThreadId = states.keys().next().value;
    if (oldestThreadId !== undefined) states.delete(oldestThreadId);
  }
  states.set(threadId, now);
  let state: "idle" | "working" | null = null;
  let latestTranscriptRecordAt: number | null = null;
  let transcriptSessionId: string | null = null;
  const nativeTerminal = deps.providerRegistry.get(
    thread.providerId,
  )?.nativeTerminal;
  const session = nativeTerminal?.session;
  const transcript = nativeTerminal?.activity?.transcript;
  if (
    nativeTerminal != null &&
    native.nativeSessionId !== null &&
    (session?.kind === "assigned" || session?.kind === "sqlite-discovered") &&
    transcript !== undefined
  ) {
    const fallbackTimestampField =
      session.kind === "sqlite-discovered"
        ? session.transcriptStartedAtField
        : undefined;
    const environment =
      thread.environmentId === null
        ? null
        : getEnvironment(deps.db, thread.environmentId);
    if (environment !== null && environment.path !== null) {
      try {
        const result = await callHostOnlineRpcForWork(deps, {
          hostId: environment.hostId,
          command: {
            type: "native_terminal.read_transcript_tail",
            sessionId: native.nativeSessionId,
            sessionRoot: nativeTerminal.sessionRoot,
            transcriptPattern: session.transcript,
            cwd: environment.path,
          },
          timeoutMs: 2_000,
        });
        states.set(threadId, Date.now());
        if (result.outcome === "available") {
          transcriptSessionId = native.nativeSessionId;
          const content = Buffer.from(result.contentBase64, "base64").toString(
            "utf8",
          );
          const records = content.split("\n").filter((line) => line.length > 0);
          for (let index = records.length - 1; index >= 0; index -= 1) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(records[index]);
            } catch {
              continue;
            }
            const recordAt = readNativeTranscriptRecordTimestamp(
              transcript,
              parsed,
              fallbackTimestampField,
            );
            if (
              recordAt !== null &&
              (latestTranscriptRecordAt === null ||
                recordAt > latestTranscriptRecordAt)
            ) {
              latestTranscriptRecordAt = recordAt;
            }
            if (state === null) {
              state = classifyNativeTranscriptRecord(transcript, parsed);
            }
            if (state !== null && latestTranscriptRecordAt !== null) break;
          }
        }
      } catch (error) {
        states.set(threadId, Date.now());
        deps.logger.debug(
          { threadId, error },
          "Native status transcript lookup failed",
        );
      }
    }
  }
  let settledSessionStart = false;
  if (transcriptSessionId !== null) {
    const current = getNativeTerminalThread(deps.db, threadId);
    if (
      current === null ||
      classifyNativeTerminalLiveness(deps, current) !== "live"
    ) {
      return;
    }
    const hasPostLaunchTranscriptEvidence =
      current.terminalSessionId === native.terminalSessionId &&
      current.nativeSessionId === transcriptSessionId &&
      current.terminalCreatedAt !== null &&
      latestTranscriptRecordAt !== null &&
      latestTranscriptRecordAt >= current.terminalCreatedAt;
    if (current.awaitingSessionStart && hasPostLaunchTranscriptEvidence) {
      settledSessionStart = settleNativeTerminalSessionStart(deps.db, {
        threadId,
      }).settled;
    }
    if (
      state !== null &&
      (!current.awaitingSessionStart || settledSessionStart)
    ) {
      stampNativeTerminalTranscriptEvidence(deps.db, {
        at: now,
        nativeSessionId: transcriptSessionId,
        threadId,
      });
    }
  }
  if (
    state === null &&
    thread.status === "active" &&
    native.nativeSessionId !== null &&
    native.initialPrompt === null &&
    native.lastEvidenceAt === null &&
    native.lastToolCallAt === null &&
    getActiveTurnId({ db: deps.db }, threadId) === null &&
    listStoredEventRows(deps.db, {
      threadId,
      types: ["turn/started", "client/turn/requested"],
      limit: 1,
    }).length === 0
  ) {
    state = "idle";
  }
  if (
    state === null ||
    (state === "working") === (thread.status === "active")
  ) {
    if (settledSessionStart) {
      deps.hub.notifyThread(
        threadId,
        ["status-changed"],
        buildThreadStatusChangeMetadata(deps, thread),
      );
    }
    return;
  }
  const outcome = applyLoggedThreadLifecycleEvent(deps, {
    event: { type: state === "idle" ? "run.succeeded" : "run.started" },
    threadId,
  });
  if (!outcome.applied && settledSessionStart) {
    deps.hub.notifyThread(
      threadId,
      ["status-changed"],
      buildThreadStatusChangeMetadata(deps, thread),
    );
  }
}

export async function sweepNativeThreadStatus(
  deps: NativeThreadStatusDeps,
  now: number,
): Promise<void> {
  const threadIds = listNativeTerminalThreadsNeedingStatusCheck(deps.db, {
    evidenceFreshAfter: now - NATIVE_TERMINAL_ACTIVITY_FRESH_FOR_MS,
    limit: NATIVE_STATUS_SWEEP_LIMIT,
  });
  for (
    let offset = 0;
    offset < threadIds.length;
    offset += NATIVE_STATUS_SWEEP_CONCURRENCY
  ) {
    await Promise.all(
      threadIds
        .slice(offset, offset + NATIVE_STATUS_SWEEP_CONCURRENCY)
        .map((threadId) =>
          reconcileNativeThreadStatus(deps, threadId).catch(
            (error: unknown) => {
              deps.logger.debug(
                { threadId, error },
                "Native status sweep reconciliation failed",
              );
            },
          ),
        ),
    );
  }
}
