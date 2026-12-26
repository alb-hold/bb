import {
  TERMINAL_DEFAULT_COLORS,
  type TerminalDefaultColors,
} from "@bb/domain";
import { emitPluginTerminalInput } from "../plugins/plugin-thread-events.js";
import {
  mergeHostAndProviderEnvironment,
  resolveHostEnvironment,
} from "../hosts/host-environment.js";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { z } from "zod";
import {
  createTerminalSession,
  clearPersistedDeviceHandoffAttention,
  dismissRetainedTerminalOutput,
  appendRetainedTerminalOutputChunks,
  clearTerminalAttention,
  getTerminalAttention,
  getNativeTerminalThread,
  getDeviceHandoffAttentionMarker,
  deleteDeviceHandoffAttentionMarker,
  listTerminalAttention,
  listPendingTerminalDaemonCloses,
  queueTerminalDaemonClose,
  takePendingTerminalDaemonClose,
  getSessionById,
  getTerminalSession,
  recordFirstTerminalFrame,
  HOST_RETAINED_OUTPUT_BYTES,
  getRetainedTerminalOutput,
  countTerminalSessions,
  listTerminalSessions,
  forgetForwardedTerminalOutputSeq,
  listThreadTerminalLatestOutputSeqs,
  listWorkEnvironmentIdsByThreadIds,
  noteForwardedTerminalOutputSeq,
  markRetainedTerminalOutputExited,
  setDeviceHandoffAttentionMarker,
  upsertTerminalAttention,
  updateTerminalSession,
  updateTerminalSessions,
  updateThread,
  TERMINAL_OUTPUT_RETENTION_MS,
  TERMINAL_USER_INPUT_REFRESH_MS,
  type TerminalSessionMutation,
  type TerminalSessionRow,
  TERMINAL_RETAINED_OUTPUT_BYTES,
} from "@bb/db";
import {
  NATIVE_TERMINAL_SETUP_DELAY_MS,
  nativeTerminalMayNeedSetup,
  findLastTerminalGridMarker,
  TERMINAL_DATA_MAX_BYTES,
  TERMINAL_GRID_OSC_PREFIX,
} from "@bb/domain";
import type {
  HostDaemonTerminalCloseReason,
  TerminalSessionCloseReason,
} from "@bb/domain";
import type {
  HostDaemonContributedEnvEntry,
  HostDaemonDaemonWsMessage,
  HostDaemonServerWsMessage,
} from "@bb/host-daemon-contract";
import { runEventLoopWorkSync } from "../system/event-loop-work.js";
import type {
  CloseTerminalRequest,
  CreateTerminalRequest,
  TerminalClientMessage,
  TerminalInputRequest,
  TerminalCreateTarget,
  TerminalListQuery,
  TerminalOutputChunk,
  TerminalOutputQuery,
  TerminalOutputResponse,
  TerminalScreenQuery,
  TerminalScreenResponse,
  TerminalDefaultColorsRequest,
  TerminalResizeRequest,
  TerminalSession,
  TerminalServerMessage,
  TerminalNotifyRequest,
  UpdateTerminalRequest,
} from "@bb/server-contract";
import { ApiError } from "../../errors.js";
import { TerminalBoundedReplay } from "./terminal-bounded-replay.js";
import type { AppDeps, ServerLogger } from "../../types.js";
import { assertUsableHostId } from "../hosts/primary-host.js";
import {
  renderTerminalScreen,
  TERMINAL_SCREEN_MAX_LINES,
  TERMINAL_SCREEN_REPLAY_BYTES,
} from "./terminal-screen.js";
import {
  requireConnectedHostSession,
  requireEnvironment,
  requirePublicThread,
  requireReadyEnvironment,
} from "../lib/entity-lookup.js";
import {
  threadEnvironmentUnavailableDetails,
  throwThreadEnvironmentUnavailable,
} from "../lib/lifecycle-api-errors.js";
import { requireWorkspaceCommandTarget } from "../environments/workspace-command-target.js";
import {
  isServerMoveSnapshotFenced,
  serverMovingError,
} from "../server-move/freeze-state.js";
import {
  type PendingRpcKey,
  PendingRpcRegistry,
} from "./pending-rpc-registry.js";
import { TerminalOutputFlowControl } from "./terminal-output-flow-control.js";
import { TerminalOutputSequenceRebase } from "./terminal-output-sequence-rebase.js";
import {
  TerminalScreenState,
  TerminalScreenStateCache,
  TERMINAL_SCREEN_STATE_CACHE_LIMIT,
  TERMINAL_SCREEN_STATE_PENDING_BYTES_LIMIT,
} from "./terminal-screen-state.js";
import {
  isTimeoutFlushableHolderMarkerPrefix,
  shouldFlushHolderMarkerChunksOnTimeout,
  stripHolderMarkerChunks,
  timeoutReleasedHolderMarkerPrefix,
  type HolderMarkerStripState,
} from "./holder-marker.js";
import { sliceUtf16Head } from "@bb/text-utils";

const DEFAULT_TERMINAL_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_TERMINAL_CLOSE_TIMEOUT_MS = 5_000;
const RETAINED_OUTPUT_FLUSH_MS = 1_000;
const RETAINED_OUTPUT_TIMER_SLICE_CHUNKS = 32;
const RETAINED_OUTPUT_TIMER_BUDGET_MS = 50;
const RETAINED_OUTPUT_CLOSE_ATTEMPTS = 3;
const DEFAULT_TERMINAL_START: NonNullable<CreateTerminalRequest["start"]> = {
  mode: "shell",
};
const HOST_HOME_INITIAL_CWD = "~";
const TERMINAL_SCROLLBACK_MAX_BYTES = 4 * 1024 * 1024;
const TERMINAL_REPLAY_PREPARE_BYTES_PER_TICK = 64 * 1024;
const TERMINAL_REPLAY_ACTIVE_MS_PER_TICK = 10;
const TERMINAL_EXIT_RETENTION_MINUTES = Math.round(
  TERMINAL_OUTPUT_RETENTION_MS / 60_000,
);
const TERMINAL_OUTPUT_NOT_RUNNING_MESSAGE =
  "Terminal output is unavailable because the session is not running";
const TERMINAL_HOLDER_MARKER_PREFIX = "\u001b]7717;bb-holder;";
const TERMINAL_HOLDER_MARKER_LIMIT = 160;
const TERMINAL_HOLDER_MARKER_TIMEOUT_MS = 250;
const TERMINAL_HOLDER_MARKER_PREFIX_BYTES = Buffer.from(
  TERMINAL_HOLDER_MARKER_PREFIX,
);
const TERMINAL_GRID_MARKER_PREFIX_BYTES = Buffer.from("\u001b]7791;bb-grid;");
const TERMINAL_OUTPUT_DISCARDED_MESSAGE = `The server no longer has the retained output of this exited terminal. The server keeps terminal output for ${TERMINAL_EXIT_RETENTION_MINUTES} minutes after a terminal exits, so read it sooner or run the command again.`;
const TERMINAL_ATTACH_CANCELLED = new Error("Terminal attach cancelled");
const REOPEN_NATIVE_TERMINAL_REPAINT_DELAY_MS = 1_500;
const DAEMON_OWNED_TERMINAL_STATUSES = ["starting", "running"] as const;
const NON_TERMINAL_SESSION_STATUSES = [
  ...DAEMON_OWNED_TERMINAL_STATUSES,
  "disconnected",
] as const;

function splitTerminalInputFrames(dataBase64: string): string[] {
  const data = Buffer.from(dataBase64, "base64");
  if (data.byteLength <= TERMINAL_DATA_MAX_BYTES) return [dataBase64];
  const frames: string[] = [];
  for (
    let offset = 0;
    offset < data.byteLength;
    offset += TERMINAL_DATA_MAX_BYTES
  ) {
    frames.push(
      data
        .subarray(offset, offset + TERMINAL_DATA_MAX_BYTES)
        .toString("base64"),
    );
  }
  return frames;
}

type TerminalOpenedMessage = Extract<
  HostDaemonDaemonWsMessage,
  { type: "terminal.opened" }
>;
type TerminalReplayMessage = Extract<
  HostDaemonDaemonWsMessage,
  { type: "terminal.replay" }
>;
type TerminalOutputMessage = Extract<
  HostDaemonDaemonWsMessage,
  { type: "terminal.output" }
>;
type TerminalApiErrorStatus = ConstructorParameters<typeof ApiError>[0];
type RunningBrowserTerminalSession = TerminalSessionRow & {
  daemonSessionId: string;
  status: "running";
};

interface TerminalScreenStateRebuild {
  bufferedBytes: number;
  bufferedChunks: TerminalOutputChunk[];
  cancelled: boolean;
  cols: number;
  daemonSessionId: string | null;
  liveFromSequence: number | null;
  nextSeq: number;
  rows: number;
  terminalId: string;
}

interface TerminalClientSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

interface PendingTerminalRpcKey extends PendingRpcKey {
  daemonSessionId: string;
  requestId: string;
  terminalId: string;
}

interface PendingTerminalCloseKey extends PendingRpcKey {
  closeReason: TerminalSessionCloseReason;
  daemonSessionId: string;
  terminalId: string;
}

type LiveFrame = NonNullable<TerminalSession["firstLiveFrame"]>;
type FrameObserver =
  | { nextSeq: number; pending?: never }
  | { nextSeq?: never; pending: LiveFrame[] };

interface PendingTerminalAttachKey extends PendingTerminalRpcKey {
  frameObserver: FrameObserver;
  requestedAt: number;
  handoffOwnerToken?: string;
  socket: TerminalClientSocket;
  sinceSeq: number;
}

interface ReplayLiveOutput {
  chunks: TerminalOutputChunk[];
  bytes: number;
}

interface RejectPendingOpenForTerminalArgs {
  code: string;
  daemonSessionId: string;
  message: string;
  status: TerminalApiErrorStatus;
  terminalId: string;
}

interface RequestTerminalClosesArgs {
  closeReason: HostDaemonTerminalCloseReason;
  sessions: readonly TerminalSessionRow[];
}

interface PublishLifecycleTerminalExitsArgs {
  code: string;
  message: string;
  previousSessionsById: ReadonlyMap<string, TerminalSessionRow>;
  sessions: readonly TerminalSessionRow[];
}

interface NotifyExitedTerminalSessionArgs {
  code: string;
  message: string;
  session: TerminalSessionRow;
}

interface TerminalDaemonCloseTarget {
  daemonSessionId: string;
  terminalId: string;
}

type TerminalDaemonOpenTarget = Extract<
  HostDaemonServerWsMessage,
  { type: "terminal.open" }
>["target"];
type TerminalLaunchTarget = Exclude<TerminalCreateTarget, { kind: "thread" }>;

interface ResolvedTerminalLaunchTarget {
  daemonTarget: TerminalDaemonOpenTarget;
  environmentId: string | null;
  hostId: string;
  initialCwd: string;
}

interface AttachBrowserTerminalArgs {
  rawReplay?: boolean;
  handoffOwnerToken?: string;
  outputAcks: boolean;
  resizeAcks: boolean;
  resizeSeqEcho?: boolean;
  socket: TerminalClientSocket;
  sinceSeq: number;
  terminalId: string;
}

interface DetachBrowserTerminalArgs {
  socket: TerminalClientSocket;
  terminalId: string;
}

interface HandleBrowserTerminalMessageArgs {
  message: TerminalClientMessage;
  socket: TerminalClientSocket;
  terminalId: string;
}

interface SendTerminalInputArgs {
  onInputWritten?: () => void;
  payload: TerminalInputRequest;
  terminalId: string;
}

interface ResizeTerminalArgs {
  payload: TerminalResizeRequest;
  terminalId: string;
}

interface ReadTerminalOutputArgs {
  query: TerminalOutputQuery;
  terminalId: string;
}

interface ReadRunningTerminalOutputArgs {
  gaps: "keep" | "drop";
  query: TerminalOutputQuery;
  session: RunningBrowserTerminalSession;
}

interface ReadExitedTerminalOutputArgs {
  query: TerminalOutputQuery;
  session: TerminalSessionRow;
}

interface RequestTerminalOutputReplayArgs {
  daemonSessionId: string;
  query: TerminalOutputQuery;
  session: TerminalSessionRow;
}

interface GetRunningBrowserTerminalArgs {
  socket: TerminalClientSocket;
  terminalId: string;
}

interface GetBrowserTerminalSessionArgs {
  reportMissing?: boolean;
  socket: TerminalClientSocket;
  terminalId: string;
}

interface SendTerminalSocketErrorArgs {
  code: string;
  message: string;
  socket: TerminalClientSocket;
}

interface DisconnectDaemonSessionTerminalsArgs {
  daemonSessionId: string;
}

interface RejectPendingAttachesForTerminalArgs {
  code: string;
  message: string;
  terminalId: string;
}

interface CloseStaleOpenedTerminalArgs {
  daemonSessionId: string;
  terminalId: string;
}

interface PublishLifecycleTerminalExitsForSessionsArgs {
  currentSessions: TerminalSessionRow[];
  exitedSessions: TerminalSessionRow[];
  message: string;
}

interface CloseThreadTerminalsForLifecycleArgs {
  closeReason: HostDaemonTerminalCloseReason;
  message: string;
  threadId: string;
}

interface TerminalSessionLifecycleOptions {
  attachTimeoutMs?: number;
  closeTimeoutMs?: number;
  config: AppDeps["config"];
  db: AppDeps["db"];
  hub: AppDeps["hub"];
  logger: ServerLogger;
  openTimeoutMs?: number;
  retainedOutputTimerClock?: () => number;
  retainedOutputTimerScheduler?: (callback: () => void) => void;
  retainedOutputMeasureClock?: () => number;
}

interface ListTerminalsArgs {
  query: TerminalListQuery;
}

interface CreateTerminalArgs {
  defaultColors?: TerminalDefaultColors;
  onTerminalStarted?: (terminalId: string) => void;
  payload: CreateTerminalRequest;
  extraContributedEnv?: HostDaemonContributedEnvEntry[];
}

interface GetTerminalArgs {
  terminalId: string;
}

interface TerminalCreatePayload {
  cols: number;
  id?: string;
  rows: number;
  cwd?: string;
  start?: NonNullable<CreateTerminalRequest["start"]>;
  title?: string;
}

interface CreateTerminalForTargetArgs {
  defaultColors?: TerminalDefaultColors;
  extraContributedEnv: HostDaemonContributedEnvEntry[];
  onTerminalStarted?: (terminalId: string) => void;
  payload: TerminalCreatePayload;
  target: TerminalLaunchTarget;
  threadId: string | null;
  title: string;
}

interface RenameTerminalArgs {
  payload: UpdateTerminalRequest;
  terminalId: string;
}

interface CloseTerminalArgs {
  caller: string;
  payload: CloseTerminalRequest;
  terminalId: string;
}

interface RestartTerminalArgs {
  terminalId: string;
}

interface CloseTerminalSessionArgs {
  caller: string;
  current: TerminalSessionRow;
  payload: CloseTerminalRequest;
}

interface CloseDeletedThreadTerminalsArgs {
  threadId: string;
}

interface CloseArchivedThreadTerminalsArgs {
  threadId: string;
}

interface CloseDestroyedEnvironmentTerminalsArgs {
  environmentId: string;
}

interface CloseRemovedHostTerminalsArgs {
  hostId: string;
}

interface ReconcileDisconnectedHostTerminalsArgs {
  daemonSessionId: string;
  hostId: string;
}

interface HandleDaemonTerminalMessageArgs {
  hostId: string;
  message: HostDaemonDaemonWsMessage;
  sessionId: string;
}

interface PendingHolderOutputChunk {
  current: TerminalSessionRow;
  sessionId: string;
  chunk: TerminalOutputChunk;
  data: Buffer;
}

interface PendingHolderOutputBuffer {
  chunks: PendingHolderOutputChunk[];
  timer: ReturnType<typeof setTimeout>;
  releasedPrefix: Buffer | null;
}

interface RefuseDaemonTerminalOpenArgs {
  message: TerminalOpenedMessage;
  sessionId: string;
}

interface HandleDaemonSessionClosedArgs {
  sessionId: string;
}

function toTerminalOutputChunk(
  chunk: TerminalOutputMessage["chunk"],
): TerminalOutputChunk {
  return chunk;
}

function stripTerminalHolderMarker(data: Buffer): {
  data: Buffer;
  terminalId: string | null;
} {
  if (
    !data
      .subarray(0, TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length)
      .equals(TERMINAL_HOLDER_MARKER_PREFIX_BYTES)
  ) {
    return { data, terminalId: null };
  }
  const end = data.indexOf(0x07, TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length);
  if (end < 0 || end > TERMINAL_HOLDER_MARKER_LIMIT) {
    return { data, terminalId: null };
  }
  const terminalId = data
    .subarray(TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length, end)
    .toString("utf8");
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(terminalId)) {
    return { data, terminalId: null };
  }
  return { data: data.subarray(end + 1), terminalId };
}

function inspectTerminalHolderMarker(data: Buffer):
  | { kind: "pending" }
  | { kind: "mismatch" }
  | {
      kind: "complete";
      markerLength: number;
      markerOffset: number;
      terminalId: string;
    } {
  let markerOffset = 0;
  if (
    !data
      .subarray(
        0,
        Math.min(data.length, TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length),
      )
      .equals(
        TERMINAL_HOLDER_MARKER_PREFIX_BYTES.subarray(
          0,
          Math.min(data.length, TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length),
        ),
      )
  ) {
    if (isTimeoutFlushableHolderMarkerPrefix(data)) {
      return { kind: "pending" };
    }
    const gridPrefixLength = Math.min(
      data.length,
      TERMINAL_GRID_MARKER_PREFIX_BYTES.length,
    );
    if (
      !data
        .subarray(0, gridPrefixLength)
        .equals(TERMINAL_GRID_MARKER_PREFIX_BYTES.subarray(0, gridPrefixLength))
    ) {
      return { kind: "mismatch" };
    }
    const gridMarkerEnd = data.indexOf(
      0x07,
      TERMINAL_GRID_MARKER_PREFIX_BYTES.length,
    );
    if (gridMarkerEnd < 0) {
      const gridMarkerBody = data
        .subarray(TERMINAL_GRID_MARKER_PREFIX_BYTES.length)
        .toString("ascii");
      return /^[0-9;]*$/u.test(gridMarkerBody) && data.length < 64
        ? { kind: "pending" }
        : { kind: "mismatch" };
    }
    const gridMarkerBody = data
      .subarray(TERMINAL_GRID_MARKER_PREFIX_BYTES.length, gridMarkerEnd)
      .toString("ascii");
    if (!/^\d{1,4};\d{1,4}$/u.test(gridMarkerBody)) {
      return { kind: "mismatch" };
    }
    markerOffset = gridMarkerEnd + 1;
  }
  const markerData = data.subarray(markerOffset);
  const prefixLength = Math.min(
    markerData.length,
    TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length,
  );
  if (
    !markerData
      .subarray(0, prefixLength)
      .equals(TERMINAL_HOLDER_MARKER_PREFIX_BYTES.subarray(0, prefixLength))
  ) {
    return { kind: "mismatch" };
  }
  if (markerData.length < TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length) {
    return { kind: "pending" };
  }
  const end = markerData.indexOf(
    0x07,
    TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length,
  );
  if (end < 0) {
    const idBytes = markerData.subarray(
      TERMINAL_HOLDER_MARKER_PREFIX_BYTES.length,
    );
    if (
      idBytes.length > 128 ||
      markerData.length >= TERMINAL_HOLDER_MARKER_LIMIT ||
      !/^[A-Za-z0-9_-]*$/u.test(idBytes.toString("ascii"))
    ) {
      return { kind: "mismatch" };
    }
    return { kind: "pending" };
  }
  const markerLength = markerOffset + end + 1;
  const marker = stripTerminalHolderMarker(markerData.subarray(0, end + 1));
  if (end + 1 > TERMINAL_HOLDER_MARKER_LIMIT || marker.terminalId === null) {
    return { kind: "mismatch" };
  }
  return {
    kind: "complete",
    markerLength,
    markerOffset,
    terminalId: marker.terminalId,
  };
}

function terminalRpcKey(
  daemonSessionId: string,
  terminalId: string,
  requestId: string,
): string {
  return `${daemonSessionId}\0${terminalId}\0${requestId}`;
}

function terminalResponseRpcKey(
  daemonSessionId: string,
  message: { requestId: string; terminalId: string },
): string {
  return terminalRpcKey(daemonSessionId, message.terminalId, message.requestId);
}

function terminalTimeoutError(code: string, message: string): () => ApiError {
  return () => new ApiError(504, code, message);
}

function titleFromCommand(command: string): string {
  const normalized = command.trim().replace(/\s+/g, " ");
  if (normalized.length <= 80) {
    return normalized;
  }
  return `${sliceUtf16Head(normalized, 77)}...`;
}

function initialTitleForTerminal(
  payload: TerminalCreatePayload,
  existingSessionCount: number,
): string {
  if (payload.title !== undefined) {
    return payload.title;
  }
  if (payload.start?.mode === "command") {
    return titleFromCommand(payload.start.command);
  }
  if (payload.start?.mode === "argv") {
    return titleFromCommand(payload.start.argv.join(" "));
  }
  return `Terminal ${existingSessionCount + 1}`;
}

function liveFrame(terminalId: string, seq: number): LiveFrame {
  return { terminalId, seq, at: Date.now(), provenance: "live" };
}

interface TerminalPromptScreen {
  cursor: TerminalScreenResponse["cursor"];
  rows: string[];
  solidRows: string[];
}

interface BoundedTerminalOutput {
  chunks: TerminalOutputChunk[];
  truncated: boolean;
}

function applyTerminalOutputBounds(args: {
  chunks: readonly TerminalOutputChunk[];
  query: TerminalOutputQuery;
  replayNextSeq: number;
  requestedSinceSeq: number;
}): BoundedTerminalOutput {
  const { chunks, query, replayNextSeq, requestedSinceSeq } = args;
  const limitedByChunks =
    query.limitChunks === undefined ? chunks : chunks.slice(-query.limitChunks);
  let truncated =
    limitedByChunks.length < chunks.length ||
    (chunks[0]?.seq ?? replayNextSeq) > requestedSinceSeq;
  if (query.tailBytes === undefined) {
    return {
      chunks: prependGridMarkerFromTrimmedChunks({
        allChunks: chunks,
        retainedChunks: [...limitedByChunks],
      }),
      truncated,
    };
  }

  const bounded: TerminalOutputChunk[] = [];
  let byteLength = 0;
  for (let index = limitedByChunks.length - 1; index >= 0; index -= 1) {
    const chunk = limitedByChunks[index];
    const chunkByteLength = Buffer.byteLength(chunk.dataBase64, "base64");
    if (bounded.length > 0 && byteLength + chunkByteLength > query.tailBytes) {
      truncated = true;
      break;
    }
    bounded.unshift(chunk);
    byteLength += chunkByteLength;
    if (byteLength >= query.tailBytes) {
      truncated = truncated || index > 0;
      break;
    }
  }
  if (bounded.length < limitedByChunks.length) {
    truncated = true;
  }
  return {
    chunks: prependGridMarkerFromTrimmedChunks({
      allChunks: chunks,
      retainedChunks: bounded,
    }),
    truncated,
  };
}

function unbrokenRun(
  chunksBySequence: ReadonlyMap<number, TerminalOutputChunk>,
  from: number,
): { end: number; start: number } {
  let start = from;
  while (chunksBySequence.has(start - 1)) start -= 1;
  let end = from;
  while (chunksBySequence.has(end)) end += 1;
  return { end, start };
}

function prependGridMarkerFromTrimmedChunks(args: {
  allChunks: readonly TerminalOutputChunk[];
  retainedChunks: TerminalOutputChunk[];
}): TerminalOutputChunk[] {
  const first = args.retainedChunks[0];
  if (first === undefined) return args.retainedChunks;
  const firstRetainedIndex = args.allChunks.findIndex(
    (chunk) => chunk.seq === first.seq,
  );
  if (firstRetainedIndex <= 0) return args.retainedChunks;
  const marker = findLastTerminalGridMarker(
    Buffer.concat(
      args.allChunks
        .slice(0, firstRetainedIndex)
        .map((chunk) => Buffer.from(chunk.dataBase64, "base64")),
    ).toString("utf8"),
  );
  if (marker === null) return args.retainedChunks;
  const firstData = Buffer.from(first.dataBase64, "base64");
  if (firstData.toString("utf8").startsWith(TERMINAL_GRID_OSC_PREFIX)) {
    return args.retainedChunks;
  }
  const markerBytes = Buffer.from(marker, "utf8");
  const retainedFirstData =
    markerBytes.byteLength + firstData.byteLength > TERMINAL_DATA_MAX_BYTES
      ? firstData.subarray(
          firstData.byteLength -
            (TERMINAL_DATA_MAX_BYTES - markerBytes.byteLength),
        )
      : firstData;
  const data = Buffer.concat([markerBytes, retainedFirstData]);
  return [
    { ...first, dataBase64: data.toString("base64") },
    ...args.retainedChunks.slice(1),
  ];
}

function terminalOutputLastLines(
  output: { chunks: TerminalOutputChunk[]; truncated: boolean },
  lines: number,
): { chunks: TerminalOutputChunk[]; truncated: boolean } {
  const text = Buffer.concat(
    output.chunks.map((chunk) => Buffer.from(chunk.dataBase64, "base64")),
  ).toString("utf8");
  const trailingNewline = text.endsWith("\n");
  const split = text.split("\n");
  if (trailingNewline) split.pop();
  const selected = split.slice(-lines);
  let selectedText = `${selected.join("\n")}${trailingNewline ? "\n" : ""}`;
  const removedText = split
    .slice(0, Math.max(0, split.length - lines))
    .join("\n");
  const marker = findLastTerminalGridMarker(removedText);
  if (marker !== null && !selectedText.startsWith(TERMINAL_GRID_OSC_PREFIX)) {
    selectedText = `${marker}${selectedText}`;
  }
  const firstSeq = output.chunks[0]?.seq ?? 0;
  return {
    chunks:
      selectedText.length === 0
        ? []
        : [
            {
              seq: firstSeq,
              dataBase64: Buffer.from(selectedText).toString("base64"),
            },
          ],
    truncated: output.truncated || split.length > lines,
  };
}

function isRunningBrowserTerminalSession(
  row: TerminalSessionRow,
): row is RunningBrowserTerminalSession {
  return row.status === "running" && row.daemonSessionId !== null;
}

function terminalRestartTarget(row: TerminalSessionRow): TerminalCreateTarget {
  if (row.threadId !== null) {
    return { kind: "thread", threadId: row.threadId };
  }
  if (row.environmentId !== null) {
    return { kind: "environment", environmentId: row.environmentId };
  }
  return {
    kind: "host_path",
    hostId: row.hostId,
    cwd: row.initialCwd === HOST_HOME_INITIAL_CWD ? null : row.initialCwd,
  };
}

function getTerminalDaemonCloseTarget(
  row: TerminalSessionRow,
): TerminalDaemonCloseTarget | null {
  if (row.daemonSessionId === null) {
    return null;
  }
  if (row.status !== "starting" && row.status !== "running") {
    return null;
  }
  return {
    daemonSessionId: row.daemonSessionId,
    terminalId: row.id,
  };
}

const terminalAttentionStateSchema = z
  .object({
    at: z.number().int().nonnegative(),
    body: z.string().max(2048).optional(),
    kind: z.enum(["bell", "osc-9", "osc-99", "osc-777"]),
    seq: z.number().int().nonnegative(),
    title: z.string().max(256).optional(),
  })
  .strict();

type TerminalAttentionState = z.infer<typeof terminalAttentionStateSchema>;

const TERMINAL_THREAD_ATTENTION_DEBOUNCE_MS = 10_000;

function getTerminalById(
  db: AppDeps["db"],
  terminalId: string,
): TerminalSessionRow | null {
  return getTerminalSession(db, { kind: "terminal", terminalId });
}

function markTerminalUserInput(
  db: AppDeps["db"],
  current: TerminalSessionRow,
): TerminalSessionRow | null {
  if (
    current.lastUserInputAt !== null &&
    Date.now() - current.lastUserInputAt < TERMINAL_USER_INPUT_REFRESH_MS
  ) {
    return null;
  }
  return updateTerminalById(db, current.id, { kind: "user-input" });
}

function updateTerminalById(
  db: AppDeps["db"],
  terminalId: string,
  update: TerminalSessionMutation,
): TerminalSessionRow | null {
  return updateTerminalSession(db, {
    scope: { kind: "terminal", terminalId },
    update,
  });
}

export class TerminalSessionLifecycle {
  private readonly lastThreadAttentionAt = new Map<string, number>();
  private readonly nativeTerminalRepaintsOnAttach = new Set<string>();
  private readonly nativeIdleReaps = new Map<
    string,
    {
      token: string;
      settled: Promise<void>;
      settle: () => void;
      cancelExpiry: () => void;
    }
  >();
  private readonly awaitingNativeIdleReap = new WeakSet<TerminalClientSocket>();
  private hasDirectTerminalViewer?: (terminalId: string) => boolean;
  private readonly pendingAttaches: PendingRpcRegistry<
    PendingTerminalAttachKey,
    TerminalReplayMessage
  >;
  private readonly pendingCloses: PendingRpcRegistry<
    PendingTerminalCloseKey,
    TerminalSessionRow
  >;
  private readonly pendingOutputReads: PendingRpcRegistry<
    PendingTerminalRpcKey,
    TerminalReplayMessage
  >;
  private readonly pendingOpens: PendingRpcRegistry<
    PendingTerminalRpcKey,
    TerminalOpenedMessage
  >;
  private readonly pendingRestarts: PendingRpcRegistry<
    PendingRpcKey,
    TerminalSession
  >;
  private readonly pendingCatchUps: PendingRpcRegistry<
    PendingTerminalRpcKey,
    TerminalReplayMessage
  >;
  private readonly directOutputSessionIds = new Set<string>();
  private readonly attachReplayAttributionWindowMs: number;
  private readonly attributedAttachFailures = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly directOutputSockets = new WeakSet<TerminalClientSocket>();
  private readonly catchingUpTerminalIds = new Set<string>();
  private readonly forwardedNextSeqByTerminalId = new Map<string, number>();
  private readonly exitListeners = new Set<
    (session: TerminalSessionRow) => void
  >();
  private readonly outputAckSocketVisibility = new WeakMap<
    TerminalClientSocket,
    boolean
  >();
  private readonly resizeAckSockets = new WeakSet<TerminalClientSocket>();
  private readonly resizeSeqEchoSockets = new WeakSet<TerminalClientSocket>();
  private readonly outputFlow: TerminalOutputFlowControl;
  private readonly outputSequenceRebase = new TerminalOutputSequenceRebase();
  private readonly terminalScreenStates = new TerminalScreenStateCache();
  private readonly rawReplaySockets = new WeakSet<TerminalClientSocket>();
  private readonly boundedReplay = new TerminalBoundedReplay();
  private readonly replayLiveOutput = new Map<string, Set<ReplayLiveOutput>>();
  private readonly terminalScreenStateRebuilds = new Map<
    string,
    TerminalScreenStateRebuild
  >();
  private terminalScreenStateRebuildQueue: Promise<void> = Promise.resolve();
  private readonly pendingHolderMarkers = new Set<string>();
  private readonly pendingHolderOutput = new Map<
    string,
    PendingHolderOutputBuffer
  >();
  private readonly releasedHolderMarkerPrefixes = new Map<string, Buffer>();
  private readonly dataPlaneHolderOutput = new Map<
    string,
    HolderMarkerStripState
  >();
  private readonly pendingRetainedOutput = new Map<
    string,
    Array<{ hostId: string; chunks: TerminalOutputChunk[] }>
  >();
  private readonly activeTerminalReplays = new Map<string, number>();
  private readonly terminalReplayWaiters = new Map<string, Set<() => void>>();
  private terminalOutputWritesStopped = false;
  private retainedOutputFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private retainedOutputContinuationScheduled = false;

  constructor(private readonly options: TerminalSessionLifecycleOptions) {
    clearPersistedDeviceHandoffAttention(options.db, Date.now());
    this.outputFlow = new TerminalOutputFlowControl({
      sendDaemonMessage: (daemonSessionId, message) => {
        const outgoing =
          message.type === "terminal.ack"
            ? {
                ...message,
                nextSeq: this.outputSequenceRebase.toDaemon(
                  message.terminalId,
                  message.nextSeq,
                ),
              }
            : message;
        this.options.hub.sendDaemonSessionMessage(daemonSessionId, outgoing);
      },
    });
    const attachTimeoutMs =
      options.attachTimeoutMs ?? DEFAULT_TERMINAL_OPEN_TIMEOUT_MS;
    this.attachReplayAttributionWindowMs = attachTimeoutMs;
    const closeTimeoutMs =
      options.closeTimeoutMs ?? DEFAULT_TERMINAL_CLOSE_TIMEOUT_MS;
    const openTimeoutMs =
      options.openTimeoutMs ?? DEFAULT_TERMINAL_OPEN_TIMEOUT_MS;
    this.pendingAttaches = new PendingRpcRegistry<
      PendingTerminalAttachKey,
      TerminalReplayMessage
    >({
      onFail: (key, error) => this.failTerminalAttach(key, error),
      onSettle: (key, message) => this.completePendingAttach(key, message),
      timeoutMs: attachTimeoutMs,
      lateTimeoutRetryMs: 1_000,
      timeoutError: terminalTimeoutError(
        "terminal_attach_timeout",
        "Timed out attaching terminal session",
      ),
    });
    this.pendingCloses = new PendingRpcRegistry<
      PendingTerminalCloseKey,
      TerminalSessionRow
    >({
      onFail: (pending, error) =>
        this.finalizeTimedOutTerminalClose(pending, error),
      timeoutMs: closeTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_close_timeout",
        "Timed out waiting for terminal process to exit",
      ),
    });
    this.pendingOutputReads = new PendingRpcRegistry({
      timeoutMs: attachTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_output_timeout",
        "Timed out reading terminal output",
      ),
    });
    this.pendingOpens = new PendingRpcRegistry({
      timeoutMs: openTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_open_timeout",
        "Timed out opening terminal session",
      ),
    });
    this.pendingRestarts = new PendingRpcRegistry({
      timeoutMs: null,
    });
    this.pendingCatchUps = new PendingRpcRegistry<
      PendingTerminalRpcKey,
      TerminalReplayMessage
    >({
      onFail: (key) => this.catchingUpTerminalIds.delete(key.terminalId),
      onSettle: (key, message) => this.completeTerminalCatchUp(key, message),
      timeoutMs: attachTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_catch_up_timeout",
        "Timed out replaying terminal output after the host reconnected",
      ),
    });
  }

  async warmTerminalScreenStates(): Promise<void> {
    const sessions = listTerminalSessions(this.options.db, {
      scope: { kind: "all", statuses: ["running"] },
      visible: false,
    });
    for (const session of sessions) {
      await yieldToEventLoop();
      this.scheduleTerminalScreenStateRebuild(session);
    }
    await this.terminalScreenStateRebuildQueue;
  }

  private scheduleTerminalScreenStateRebuild(
    session: TerminalSessionRow,
    liveFromSequence: number | null = null,
  ): void {
    if (
      this.terminalOutputWritesStopped ||
      this.terminalScreenStates.has(session.id) ||
      this.terminalScreenStateRebuilds.has(session.id) ||
      (liveFromSequence !== null &&
        this.terminalScreenStateRebuilds.size >=
          TERMINAL_SCREEN_STATE_CACHE_LIMIT) ||
      session.status !== "running"
    ) {
      return;
    }
    const rebuild: TerminalScreenStateRebuild = {
      bufferedBytes: 0,
      bufferedChunks: [],
      cancelled: false,
      cols: session.cols,
      daemonSessionId: session.daemonSessionId,
      liveFromSequence,
      nextSeq: 0,
      rows: session.rows,
      terminalId: session.id,
    };
    this.terminalScreenStateRebuilds.set(session.id, rebuild);
    this.terminalScreenStateRebuildQueue = this.terminalScreenStateRebuildQueue
      .then(() => this.rebuildTerminalScreenState(session, rebuild))
      .catch((error: unknown) => {
        if (this.terminalScreenStateRebuilds.get(session.id) === rebuild) {
          this.terminalScreenStateRebuilds.delete(session.id);
        }
        this.options.logger.warn(
          { err: error, terminalId: session.id },
          "Failed to rebuild maintained terminal screen",
        );
      });
  }

  private async rebuildTerminalScreenState(
    session: TerminalSessionRow,
    rebuild: TerminalScreenStateRebuild,
  ): Promise<void> {
    let state: TerminalScreenState | null = null;
    try {
      if (rebuild.liveFromSequence !== null) {
        await this.waitForTerminalReplay(session.id);
      }
      await yieldToEventLoop();
      if (!this.isTerminalScreenStateRebuildActive(rebuild)) return;
      const current = getTerminalById(this.options.db, session.id);
      if (
        current === null ||
        current.status !== "running" ||
        current.daemonSessionId !== rebuild.daemonSessionId
      ) {
        return;
      }
      const liveFrom = rebuild.liveFromSequence;
      const retained = getRetainedTerminalOutput(this.options.db, {
        hostId: current.hostId,
        terminalSessionId: current.id,
        now: Date.now(),
        wholeChunksOnly: liveFrom !== null,
      });
      if (liveFrom === null && retained !== null && retained[0]?.seq !== 0)
        return;
      const chunks =
        liveFrom === null
          ? (retained ?? [])
          : this.readLiveFrameHistory(current, retained ?? [], liveFrom);
      if (chunks === null) {
        this.terminalScreenStates.markHistoryUnavailable(session.id);
        return;
      }
      state = new TerminalScreenState(rebuild.cols, rebuild.rows);
      for (const chunk of chunks) {
        if (!this.isTerminalScreenStateRebuildActive(rebuild)) return;
        state.push(chunk.seq, Buffer.from(chunk.dataBase64, "base64"));
        rebuild.nextSeq = Math.max(rebuild.nextSeq, chunk.seq + 1);
        await yieldToEventLoop();
      }
      if ((await state.snapshot()) === null) return;
      for (;;) {
        if (!this.isTerminalScreenStateRebuildActive(rebuild)) return;
        const buffered = rebuild.bufferedChunks.splice(0);
        rebuild.bufferedBytes = 0;
        for (const chunk of buffered) {
          if (!this.isTerminalScreenStateRebuildActive(rebuild)) return;
          state.pushBase64(
            chunk.seq,
            chunk.dataBase64,
            this.frameCallback(session, chunk.seq),
          );
          rebuild.nextSeq = Math.max(rebuild.nextSeq, chunk.seq + 1);
          await yieldToEventLoop();
        }
        if ((await state.snapshot()) === null) return;
        if (rebuild.bufferedChunks.length === 0) {
          if (!this.isTerminalScreenStateRebuildActive(rebuild)) return;
          this.terminalScreenStates.install(session.id, state);
          state = null;
          return;
        }
      }
    } finally {
      state?.dispose();
      if (this.terminalScreenStateRebuilds.get(session.id) === rebuild) {
        this.terminalScreenStateRebuilds.delete(session.id);
      }
    }
  }

  private readLiveFrameHistory(
    session: TerminalSessionRow,
    retained: TerminalOutputChunk[],
    liveFrom: number,
  ): TerminalOutputChunk[] | null {
    if (liveFrom > TERMINAL_SCREEN_REPLAY_BYTES) return null;
    const bySequence = new Map<number, TerminalOutputChunk>();
    const add = (chunks: TerminalOutputChunk[]) => {
      for (const chunk of chunks) {
        if (chunk.seq < liveFrom) bySequence.set(chunk.seq, chunk);
      }
    };
    add(retained);
    for (const batch of this.pendingRetainedOutput.get(session.id) ?? []) {
      if (batch.hostId === session.hostId) add(batch.chunks);
    }
    const history: TerminalOutputChunk[] = [];
    let bytes = 0;
    for (let sequence = 0; sequence < liveFrom; sequence += 1) {
      const chunk = bySequence.get(sequence);
      if (chunk === undefined) return null;
      bytes += Buffer.byteLength(chunk.dataBase64, "base64");
      if (bytes > TERMINAL_SCREEN_REPLAY_BYTES) return null;
      history.push(chunk);
    }
    return history;
  }

  private isTerminalScreenStateRebuildActive(
    rebuild: TerminalScreenStateRebuild,
  ): boolean {
    return (
      !rebuild.cancelled &&
      !this.terminalOutputWritesStopped &&
      this.terminalScreenStateRebuilds.get(rebuild.terminalId) === rebuild
    );
  }

  private cancelTerminalScreenStateRebuild(terminalId: string): void {
    const rebuild = this.terminalScreenStateRebuilds.get(terminalId);
    if (rebuild === undefined) return;
    rebuild.cancelled = true;
    rebuild.bufferedChunks.length = 0;
    rebuild.bufferedBytes = 0;
    this.terminalScreenStateRebuilds.delete(terminalId);
  }

  private resizeTerminalScreenState(session: TerminalSessionRow): void {
    if (this.terminalScreenStateRebuilds.has(session.id)) {
      this.cancelTerminalScreenStateRebuild(session.id);
      this.scheduleTerminalScreenStateRebuild(session);
      return;
    }
    this.terminalScreenStates.resize(session.id, session.cols, session.rows);
  }

  private setForwardedNextSeq(
    terminalId: string,
    nextSeq: number,
    threadId: string | null,
  ): void {
    const hadForwardedOutput =
      (this.forwardedNextSeqByTerminalId.get(terminalId) ?? 0) > 0;
    this.forwardedNextSeqByTerminalId.set(terminalId, nextSeq);
    noteForwardedTerminalOutputSeq(terminalId, nextSeq - 1);
    if (!hadForwardedOutput && nextSeq > 0 && threadId !== null) {
      this.options.hub.notifyThread(threadId, ["terminals-changed"]);
    }
  }

  private forgetForwardedNextSeq(terminalId: string): void {
    this.forwardedNextSeqByTerminalId.delete(terminalId);
    forgetForwardedTerminalOutputSeq(terminalId);
  }

  latestThreadOutputSeqs(
    threadId: string,
    terminalId?: string,
  ): Record<string, number> {
    for (const session of listTerminalSessions(this.options.db, {
      scope: { kind: "thread", threadId },
      visible: false,
    })) {
      if (terminalId !== undefined && session.id !== terminalId) continue;
      try {
        this.flushRetainedOutput(session.id);
      } catch {
        continue;
      }
    }
    return listThreadTerminalLatestOutputSeqs(
      this.options.db,
      threadId,
      terminalId,
    );
  }

  listTerminals(args: ListTerminalsArgs): TerminalSession[] {
    const { query } = args;
    if (query.threadId !== undefined) {
      requirePublicThread(this.options.db, query.threadId);
      return listTerminalSessions(this.options.db, {
        scope: { kind: "thread", threadId: query.threadId },
        visible: true,
      }).map((row) => this.toTerminalSession(row));
    }
    if (query.environmentId !== undefined) {
      requireEnvironment(this.options.db, query.environmentId);
      return listTerminalSessions(this.options.db, {
        scope: {
          environmentId: query.environmentId,
          kind: "threadless-environment",
        },
        visible: true,
      }).map((row) => this.toTerminalSession(row));
    }
    const hostId = query.hostId;
    if (hostId === undefined) {
      return [];
    }
    assertUsableHostId(
      {
        config: this.options.config,
        db: this.options.db,
        hub: this.options.hub,
      },
      { hostId },
    );
    return listTerminalSessions(this.options.db, {
      scope: { kind: "all" },
      visible: true,
    })
      .filter(
        (session) =>
          session.threadId === null &&
          session.environmentId === null &&
          session.hostId === hostId &&
          (query.cwd === undefined || session.initialCwd === query.cwd),
      )
      .map((row) => this.toTerminalSession(row));
  }

  listAttention(): TerminalSession[] {
    return listTerminalAttention(this.options.db).flatMap(
      ({ terminalSessionId }) => {
        const row = getTerminalById(this.options.db, terminalSessionId);
        return row === null ? [] : [this.toTerminalSession(row)];
      },
    );
  }

  clearAttention(terminalId: string): TerminalSession {
    const row = getTerminalById(this.options.db, terminalId);
    if (row === null) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    this.clearTerminalAttention(terminalId);
    const updated = getTerminalById(this.options.db, terminalId);
    if (updated === null) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    return this.toTerminalSession(updated);
  }

  getTerminal(args: GetTerminalArgs): TerminalSession {
    const session = getTerminalById(this.options.db, args.terminalId);
    if (!session) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    return this.toTerminalSession(session);
  }

  private toTerminalSession(row: TerminalSessionRow): TerminalSession {
    const attention = getTerminalAttention(this.options.db, row.id);
    return {
      id: row.id,
      threadId: row.threadId,
      environmentId: row.environmentId,
      hostId: row.hostId,
      title: row.title,
      initialCwd: row.initialCwd,
      cols: row.cols,
      rows: row.rows,
      status: row.status,
      exitCode: row.exitCode,
      closeReason: row.closeReason,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastUserInputAt: row.lastUserInputAt,
      ...(row.storedFirstLiveFrame && {
        firstLiveFrame: {
          ...row.storedFirstLiveFrame,
          terminalId: row.id,
          provenance: "live" as const,
        },
      }),
      attention:
        attention === null || attention.clearedAt !== null
          ? null
          : {
              at: attention.attentionAt,
              body: attention.body ?? undefined,
              kind: attention.kind,
              seq: attention.seq,
              title: attention.title ?? undefined,
            },
    };
  }

  notifyTerminal(args: {
    payload: TerminalNotifyRequest;
    terminalId: string;
  }): TerminalSession {
    const session = getTerminalById(this.options.db, args.terminalId);
    if (!session || session.status !== "running") {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Running terminal not found",
      );
    }
    this.recordTerminalAttention({
      source: "api",
      terminalId: session.id,
      kind: "osc-9",
      ...args.payload,
    });
    return this.toTerminalSession(session);
  }

  setDeviceHandoffAttention(terminalId: string, pending: boolean): void {
    const session = getTerminalById(this.options.db, terminalId);
    if (!session || (pending && session.status !== "running")) return;
    if (pending) {
      this.recordTerminalAttention({
        source: "api",
        terminalId,
        kind: "osc-9",
        title: "Link waiting for this device",
        body: "",
        deviceHandoff: true,
      });
      return;
    }
    this.clearDeviceHandoffAttention(terminalId);
  }

  private recordTerminalAttention(
    attention:
      | (Omit<TerminalAttentionState, "at" | "seq"> & {
          at?: number;
          source: "api";
          deviceHandoff?: boolean;
          terminalId: string;
        })
      | (Omit<TerminalAttentionState, "at"> & {
          at?: number;
          deviceHandoff?: boolean;
          source: "daemon";
          terminalId: string;
        }),
  ): number | null {
    const session = getTerminalById(this.options.db, attention.terminalId);
    if (!session || session.status !== "running") return null;
    const now = attention.at ?? Date.now();
    const source = attention.source;
    const daemonSeq = source === "daemon" ? attention.seq : null;
    const { deviceHandoff, terminalId, ...value } = attention;
    const previous = getTerminalAttention(this.options.db, terminalId);
    if (
      daemonSeq !== null &&
      previous?.daemonSeq !== null &&
      previous?.daemonSeq !== undefined &&
      daemonSeq <= previous.daemonSeq
    ) {
      return null;
    }
    const seq =
      daemonSeq !== null
        ? Math.max((previous?.seq ?? -1) + 1, daemonSeq)
        : (previous?.seq ?? 0) + 1;
    const persistAttention = this.options.db.$client.transaction(() => {
      upsertTerminalAttention(this.options.db, {
        terminalSessionId: terminalId,
        seq,
        daemonSeq: daemonSeq ?? previous?.daemonSeq ?? null,
        kind: value.kind,
        title: value.title ?? null,
        body: value.body ?? null,
        attentionAt: now,
      });
      if (deviceHandoff) {
        setDeviceHandoffAttentionMarker(this.options.db, terminalId, seq);
      }
    });
    persistAttention();
    if (session.threadId !== null) {
      const previous = this.lastThreadAttentionAt.get(session.threadId) ?? 0;
      if (now - previous >= TERMINAL_THREAD_ATTENTION_DEBOUNCE_MS) {
        updateThread(this.options.db, this.options.hub, session.threadId, {
          latestAttentionAt: now,
        });
        this.lastThreadAttentionAt.set(session.threadId, now);
      }
      this.options.hub.notifyThread(session.threadId, [
        "terminals-changed",
        "status-changed",
      ]);
    }
    return seq;
  }

  private clearTerminalAttention(terminalId: string): void {
    const session = getTerminalById(this.options.db, terminalId);
    const attention = getTerminalAttention(this.options.db, terminalId);
    if (attention === null || attention.clearedAt !== null) return;
    clearTerminalAttention(this.options.db, terminalId, Date.now());
    const updatedSession = getTerminalById(this.options.db, terminalId);
    if (updatedSession !== null) {
      this.options.hub.sendTerminalClientMessage(terminalId, {
        type: "session-updated",
        session: this.toTerminalSession(updatedSession),
      });
    }
    if (session?.threadId !== null && session?.threadId !== undefined) {
      this.options.hub.notifyThread(session.threadId, [
        "terminals-changed",
        "status-changed",
      ]);
    }
  }

  private clearDeviceHandoffAttention(terminalId: string): void {
    const marker = getDeviceHandoffAttentionMarker(this.options.db, terminalId);
    if (marker === null) return;
    const attention = getTerminalAttention(this.options.db, terminalId);
    deleteDeviceHandoffAttentionMarker(
      this.options.db,
      terminalId,
      marker.attentionSeq,
    );
    if (
      attention?.seq !== marker.attentionSeq ||
      attention.clearedAt !== null
    ) {
      return;
    }
    this.clearTerminalAttention(terminalId);
  }

  async createTerminal(args: CreateTerminalArgs): Promise<TerminalSession> {
    const { id, target } = args.payload;
    if (id !== undefined && getTerminalById(this.options.db, id)) {
      throw new ApiError(
        409,
        "terminal_id_conflict",
        `Terminal session ${id} already exists`,
      );
    }
    const existingSessionCount = this.countExistingSessionsForTarget(target);
    const launchTarget =
      target.kind === "thread"
        ? this.resolveThreadTerminalCreateTarget(target)
        : target;
    return this.createTerminalForTarget({
      ...(args.defaultColors ? { defaultColors: args.defaultColors } : {}),
      extraContributedEnv: args.extraContributedEnv ?? [],
      ...(args.onTerminalStarted === undefined
        ? {}
        : { onTerminalStarted: args.onTerminalStarted }),
      payload: args.payload,
      target: launchTarget,
      threadId: target.kind === "thread" ? target.threadId : null,
      title: initialTitleForTerminal(args.payload, existingSessionCount),
    });
  }

  private countExistingSessionsForTarget(target: TerminalCreateTarget): number {
    switch (target.kind) {
      case "thread": {
        const thread = requirePublicThread(this.options.db, target.threadId);
        return countTerminalSessions(this.options.db, {
          scope: { kind: "thread", threadId: thread.id },
          visible: false,
        });
      }
      case "environment":
        return countTerminalSessions(this.options.db, {
          scope: {
            environmentId: target.environmentId,
            kind: "threadless-environment",
          },
          visible: false,
        });
      case "host_path":
        return countTerminalSessions(this.options.db, {
          scope: { kind: "host-path", hostId: target.hostId, cwd: target.cwd },
          visible: true,
        });
    }
  }

  private resolveThreadTerminalCreateTarget(
    target: Extract<TerminalCreateTarget, { kind: "thread" }>,
  ): TerminalLaunchTarget {
    const thread = requirePublicThread(this.options.db, target.threadId);
    const workEnvironmentIds =
      listWorkEnvironmentIdsByThreadIds(this.options.db, {
        threadIds: [thread.id],
      }).get(thread.id) ?? [];
    if (target.environmentId !== undefined) {
      if (
        target.environmentId !== thread.environmentId &&
        !workEnvironmentIds.includes(target.environmentId)
      ) {
        throw new ApiError(
          400,
          "invalid_request",
          `Environment ${target.environmentId} is neither the environment of thread ${thread.id} nor one it works in`,
        );
      }
      return { kind: "environment", environmentId: target.environmentId };
    }
    if (thread.environmentId === null && workEnvironmentIds.length > 1) {
      throw new ApiError(
        400,
        "invalid_request",
        `Thread ${thread.id} works in several environments (${workEnvironmentIds.join(", ")}): name the one to open the terminal in`,
      );
    }
    const environmentId = thread.environmentId ?? workEnvironmentIds[0];
    if (!environmentId) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("never_attached", null),
      );
    }
    return { kind: "environment", environmentId };
  }

  private async createTerminalForTarget(
    args: CreateTerminalForTargetArgs,
  ): Promise<TerminalSession> {
    const launchTarget = this.resolveTerminalLaunchTarget(args.target);
    const daemonSession = requireConnectedHostSession(
      this.options,
      launchTarget.hostId,
    );
    const start = args.payload.start ?? DEFAULT_TERMINAL_START;
    const startingSession = createTerminalSession(this.options.db, {
      cols: args.payload.cols,
      daemonSessionId: daemonSession.id,
      environmentId: launchTarget.environmentId,
      hostId: launchTarget.hostId,
      id: args.payload.id,
      initialCwd: launchTarget.initialCwd,
      rows: args.payload.rows,
      status: "starting",
      threadId: args.threadId,
      title: args.title,
    });
    if (args.defaultColors)
      updateTerminalById(this.options.db, startingSession.id, {
        kind: "default-colors",
        defaultColors: args.defaultColors,
      });
    const requestId = randomUUID();
    const openMessage: HostDaemonServerWsMessage = {
      type: "terminal.open",
      ...(args.defaultColors ? { defaultColors: args.defaultColors } : {}),
      contributedEnv: mergeHostAndProviderEnvironment(
        await resolveHostEnvironment(this.options, {
          hostId: launchTarget.hostId,
          projectId:
            launchTarget.environmentId === null
              ? null
              : requireEnvironment(this.options.db, launchTarget.environmentId)
                  .projectId,
        }),
        args.extraContributedEnv,
      ),
      requestId,
      terminalId: startingSession.id,
      ...(args.threadId !== null ? { threadId: args.threadId } : {}),
      target: launchTarget.daemonTarget,
      ...(args.payload.cwd !== undefined ? { cwd: args.payload.cwd } : {}),
      cols: args.payload.cols,
      rows: args.payload.rows,
      start,
    };

    const pendingOpenKey = terminalRpcKey(
      daemonSession.id,
      startingSession.id,
      requestId,
    );
    const pendingOpen = this.pendingOpens.claim({
      daemonSessionId: daemonSession.id,
      requestId,
      rpcKey: pendingOpenKey,
      terminalId: startingSession.id,
    }).promise;
    this.pendingHolderMarkers.add(startingSession.id);
    const sent = this.options.hub.sendDaemonSessionMessage(
      daemonSession.id,
      openMessage,
    );
    if (!sent) {
      this.flushPendingHolderOutput(startingSession.id);
      this.pendingOpens.cancel(pendingOpenKey);
      const exited = updateTerminalById(this.options.db, startingSession.id, {
        closeReason: "daemon-disconnect",
        exitCode: null,
        kind: "exit",
      });
      if (exited) {
        this.notifyTerminalSessionChanged(exited);
      }
      throw new ApiError(
        502,
        "host_disconnected",
        `Host is not connected for terminal ${exited?.id ?? startingSession.id}`,
      );
    }

    let opened: TerminalOpenedMessage;
    try {
      opened = await pendingOpen;
    } catch (error) {
      const code = error instanceof ApiError ? error.body.code : null;
      const fenced = isServerMoveSnapshotFenced(this.options.db);
      if (code === "terminal_open_timeout" || code === "server_moving") {
        if (!fenced) {
          const exited = updateTerminalById(
            this.options.db,
            startingSession.id,
            {
              closeReason: "open-timeout",
              exitCode: null,
              kind: "exit",
            },
          );
          if (exited) {
            this.notifyTerminalSessionChanged(exited);
          }
        }
        this.options.hub.sendDaemonSessionMessage(daemonSession.id, {
          type: "terminal.close",
          terminalId: startingSession.id,
          reason: "open-timeout",
        });
      } else if (!fenced && code !== "host_disconnected") {
        const exited = updateTerminalById(this.options.db, startingSession.id, {
          closeReason: "process-exit",
          exitCode: null,
          kind: "exit",
        });
        if (exited) {
          this.notifyTerminalSessionChanged(exited);
        }
      }
      throw error;
    }

    const runningSession = updateTerminalSession(this.options.db, {
      scope: {
        daemonSessionId: daemonSession.id,
        kind: "daemon",
        statuses: ["starting"],
        terminalId: startingSession.id,
      },
      update: {
        cols: opened.cols,
        daemonSessionId: daemonSession.id,
        initialCwd: opened.initialCwd,
        kind: "running",
        rows: opened.rows,
        title: args.payload.title ?? opened.title,
      },
    });
    if (!runningSession) {
      const finished = getTerminalById(this.options.db, startingSession.id);
      if (
        finished?.status === "exited" &&
        finished.closeReason === "process-exit"
      ) {
        return this.toTerminalSession(finished);
      }
      this.closeStaleOpenedTerminal({
        daemonSessionId: daemonSession.id,
        terminalId: startingSession.id,
      });
      throw new ApiError(
        409,
        "terminal_open_cancelled",
        "Terminal session was cancelled before it opened",
      );
    }
    this.terminalScreenStates.create(
      runningSession.id,
      runningSession.cols,
      runningSession.rows,
    );
    args.onTerminalStarted?.(runningSession.id);
    this.notifyTerminalSessionChanged(runningSession);
    return this.toTerminalSession(runningSession);
  }

  private resolveTerminalLaunchTarget(
    target: TerminalLaunchTarget,
  ): ResolvedTerminalLaunchTarget {
    switch (target.kind) {
      case "environment": {
        const environment = requireReadyEnvironment(
          this.options.db,
          target.environmentId,
        );
        const workspaceTarget = requireWorkspaceCommandTarget(environment);
        return {
          daemonTarget: {
            kind: "workspace",
            environmentId: workspaceTarget.environmentId,
            workspaceContext: workspaceTarget.workspaceContext,
          },
          environmentId: environment.id,
          hostId: workspaceTarget.hostId,
          initialCwd: workspaceTarget.workspaceContext.workspacePath,
        };
      }
      case "host_path":
        assertUsableHostId(
          {
            config: this.options.config,
            db: this.options.db,
            hub: this.options.hub,
          },
          { hostId: target.hostId },
        );
        return {
          daemonTarget: {
            kind: "host_path",
            cwd: target.cwd,
          },
          environmentId: null,
          hostId: target.hostId,
          initialCwd: target.cwd ?? HOST_HOME_INITIAL_CWD,
        };
    }
  }

  renameTerminal(args: RenameTerminalArgs): TerminalSession {
    const renamed = updateTerminalById(this.options.db, args.terminalId, {
      kind: "title",
      title: args.payload.title,
    });
    if (!renamed) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    this.notifyTerminalSessionChanged(renamed);
    const session = this.toTerminalSession(renamed);
    this.options.hub.sendTerminalClientMessage(renamed.id, {
      type: "session-updated",
      session,
    });
    return session;
  }

  async restartTerminal(args: RestartTerminalArgs): Promise<TerminalSession> {
    const pending = this.pendingRestarts.claim({ rpcKey: args.terminalId });
    if (pending.created) {
      void this.restartTerminalOnce(args.terminalId).then(
        (session) => this.pendingRestarts.settle(args.terminalId, session),
        (error) =>
          this.pendingRestarts.fail(
            args.terminalId,
            error instanceof Error ? error : new Error(String(error)),
          ),
      );
    }
    return pending.promise;
  }

  private async restartTerminalOnce(
    terminalId: string,
  ): Promise<TerminalSession> {
    const current = getTerminalById(this.options.db, terminalId);
    if (!current) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }

    const replacement = await this.createTerminal({
      payload: {
        cols: current.cols,
        rows: current.rows,
        start: { mode: "shell" },
        target: terminalRestartTarget(current),
        title: current.title,
      },
    });
    if (current.status === "exited") {
      return replacement;
    }

    try {
      await this.closeTerminalSession({
        caller: "terminal-restart",
        current,
        payload: { mode: "force", reason: "user" },
      });
    } catch (error) {
      const replacementRow = getTerminalById(this.options.db, replacement.id);
      if (replacementRow) {
        void this.closeTerminalSession({
          caller: "terminal-restart-cleanup",
          current: replacementRow,
          payload: { mode: "force", reason: "user" },
        }).catch((cleanupError) => {
          this.options.logger.warn(
            {
              err:
                cleanupError instanceof Error
                  ? cleanupError
                  : new Error(String(cleanupError)),
              terminalId: replacement.id,
            },
            "Failed to clean up replacement terminal after restart failure",
          );
        });
      }
      throw error;
    }
    return replacement;
  }

  async closeTerminal(args: CloseTerminalArgs): Promise<TerminalSession> {
    const current = getTerminalById(this.options.db, args.terminalId);
    if (!current) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    return this.closeTerminalSession({
      caller: args.caller,
      current,
      payload: args.payload,
    });
  }

  private async closeTerminalSession(
    args: CloseTerminalSessionArgs,
  ): Promise<TerminalSession> {
    const current = args.current;
    this.options.logger.info(
      {
        caller: args.caller,
        closeReason: current.closeReason,
        mode: args.payload.mode,
        reason: args.payload.reason,
        status: current.status,
        terminalId: current.id,
      },
      "Terminal close requested",
    );
    const terminalCloseReason =
      args.payload.reason === "client-cleanup" ? "user" : args.payload.reason;
    if (current.status === "exited") {
      if (args.payload.reason === "user") {
        await this.waitForTerminalReplay(current.id);
        if (this.terminalOutputWritesStopped)
          return this.toTerminalSession(current);
        this.flushRetainedOutput(current.id);
        dismissRetainedTerminalOutput(
          this.options.db,
          current.id,
          current.hostId,
          Date.now(),
        );
      }
      if (
        current.closeReason === "daemon-disconnect" &&
        args.payload.reason === "user"
      ) {
        this.queueDaemonCloseForReconnect(current);
        return this.toTerminalSession(
          updateTerminalById(this.options.db, current.id, {
            closeReason: "user",
            exitCode: current.exitCode,
            kind: "exit",
          }) ?? current,
        );
      }
      return this.toTerminalSession(current);
    }
    if (
      args.payload.reason === "client-cleanup" &&
      current.status === "disconnected" &&
      current.threadId !== null &&
      getNativeTerminalThread(this.options.db, current.threadId)
        ?.terminalSessionId === current.id
    ) {
      return this.toTerminalSession(current);
    }
    if (args.payload.mode === "if-clean" && current.lastUserInputAt !== null) {
      return this.toTerminalSession(current);
    }
    if (
      current.daemonSessionId === null ||
      (current.status !== "starting" && current.status !== "running")
    ) {
      return this.finishTerminalCloseWithoutDaemon({
        current,
        reason: terminalCloseReason,
      });
    }

    const pending = this.pendingCloses.claim({
      closeReason: terminalCloseReason,
      daemonSessionId: current.daemonSessionId,
      rpcKey: terminalRpcKey(current.daemonSessionId, current.id, current.id),
      terminalId: current.id,
    });
    if (pending.created) {
      const sent = this.options.hub.sendDaemonSessionMessage(
        current.daemonSessionId,
        {
          type: "terminal.close",
          terminalId: current.id,
          reason: terminalCloseReason,
        },
      );
      if (!sent) {
        this.disconnectDaemonSessionTerminals({
          daemonSessionId: current.daemonSessionId,
        });
        this.rejectPendingClose(
          current.id,
          new ApiError(502, "host_disconnected", "Host is not connected"),
        );
      }
    }
    try {
      return this.toTerminalSession(await pending.promise);
    } catch (error) {
      const finalized = getTerminalById(this.options.db, current.id);
      if (
        finalized?.status === "exited" &&
        finalized.closeReason === terminalCloseReason
      ) {
        return this.toTerminalSession(finalized);
      }
      throw error;
    }
  }

  private finishTerminalCloseWithoutDaemon(args: {
    current: TerminalSessionRow;
    reason: TerminalSessionCloseReason;
  }): TerminalSession {
    if (args.current.status === "disconnected") {
      this.queueDaemonCloseForReconnect(args.current);
    }
    const closed = updateTerminalById(this.options.db, args.current.id, {
      closeReason: args.reason,
      exitCode: args.current.exitCode,
      kind: "exit",
    });
    const session = closed ?? args.current;
    this.notifyExitedTerminalSession({
      session,
      code: "terminal_closed",
      message: "Terminal session closed",
    });
    return this.toTerminalSession(session);
  }

  private queueDaemonCloseForReconnect(session: TerminalSessionRow): void {
    queueTerminalDaemonClose(this.options.db, {
      hostId: session.hostId,
      now: Date.now(),
      terminalSessionId: session.id,
    });
  }

  private deliverPendingDaemonCloses(args: {
    daemonSessionId: string;
    hostId: string;
  }): void {
    for (const pending of listPendingTerminalDaemonCloses(
      this.options.db,
      args.hostId,
    )) {
      const row = getTerminalById(this.options.db, pending.terminalSessionId);
      if (!row || row.status !== "exited") {
        takePendingTerminalDaemonClose(
          this.options.db,
          pending.terminalSessionId,
        );
        continue;
      }
      const sent = this.options.hub.sendDaemonSessionMessage(
        args.daemonSessionId,
        {
          type: "terminal.close",
          terminalId: row.id,
          reason:
            row.closeReason === null || row.closeReason === "host-removed"
              ? "daemon-disconnect"
              : row.closeReason,
        },
      );
      if (!sent) continue;
      this.options.logger.info(
        { terminalId: row.id, sessionId: args.daemonSessionId },
        "Asked the reconnected daemon to close a terminal that was closed while it was disconnected",
      );
    }
  }

  sendTerminalInput(args: SendTerminalInputArgs): TerminalSession {
    const current = getTerminalById(this.options.db, args.terminalId);
    if (!current) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    if (
      !isRunningBrowserTerminalSession(current) ||
      this.nativeIdleReapInFlight(args.terminalId, current)
    ) {
      throw new ApiError(
        409,
        "terminal_not_running",
        "Terminal session is not running",
      );
    }

    const markedInput = markTerminalUserInput(this.options.db, current);
    const session = markedInput ?? current;
    if (markedInput) {
      this.notifyTerminalSessionChanged(markedInput);
      this.options.hub.sendTerminalClientMessage(markedInput.id, {
        type: "session-updated",
        session: this.toTerminalSession(markedInput),
      });
    }

    for (const [frame, dataBase64] of splitTerminalInputFrames(
      args.payload.dataBase64,
    ).entries()) {
      const sent = this.options.hub.sendDaemonSessionMessage(
        current.daemonSessionId,
        {
          type: "terminal.input",
          terminalId: current.id,
          dataBase64,
        },
      );
      if (!sent) {
        this.disconnectDaemonSessionTerminals({
          daemonSessionId: current.daemonSessionId,
        });
        throw new ApiError(502, "host_disconnected", "Host is not connected");
      }
      if (frame === 0) args.onInputWritten?.();
    }
    if (args.payload.dataBase64.length > 0) {
      this.clearTerminalAttention(current.id);
      emitPluginTerminalInput(this.toTerminalSession(session));
    }
    return this.toTerminalSession(session);
  }

  setTerminalDefaultColors(args: {
    terminalId: string;
    payload: TerminalDefaultColorsRequest;
  }): TerminalSession {
    const current = getTerminalById(this.options.db, args.terminalId);
    if (!current)
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    if (
      !this.options.hub.terminalViewerHasControl(
        current.id,
        args.payload.viewerToken,
      )
    )
      throw new ApiError(
        403,
        "terminal_control_required",
        "Only the controlling viewer may set terminal colours",
      );
    if (!isRunningBrowserTerminalSession(current))
      throw new ApiError(
        409,
        "terminal_not_running",
        "Terminal session is not running",
      );
    const colors = {
      foreground: args.payload.foreground,
      background: args.payload.background,
    };
    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      { type: "terminal.default-colors", terminalId: current.id, ...colors },
    );
    if (!sent)
      throw new ApiError(502, "host_disconnected", "Host is not connected");
    updateTerminalById(this.options.db, current.id, {
      kind: "default-colors",
      defaultColors: colors,
    });
    return this.toTerminalSession(current);
  }

  resizeTerminal(args: ResizeTerminalArgs): TerminalSession {
    const current = getTerminalById(this.options.db, args.terminalId);
    if (!current) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    if (!isRunningBrowserTerminalSession(current)) {
      throw new ApiError(
        409,
        "terminal_not_running",
        "Terminal session is not running",
      );
    }

    const resized =
      current.cols === args.payload.cols && current.rows === args.payload.rows
        ? current
        : updateTerminalById(this.options.db, current.id, {
            cols: args.payload.cols,
            kind: "size",
            rows: args.payload.rows,
          });
    const session = resized ?? current;
    if (resized && resized !== current) {
      this.resizeTerminalScreenState(resized);
      this.notifyTerminalSessionChanged(resized);
      this.options.hub.sendTerminalClientMessage(resized.id, {
        type: "session-updated",
        session: this.toTerminalSession(resized),
      });
    }

    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      {
        type: "terminal.resize",
        terminalId: current.id,
        cols: args.payload.cols,
        rows: args.payload.rows,
      },
    );
    if (!sent) {
      this.disconnectDaemonSessionTerminals({
        daemonSessionId: current.daemonSessionId,
      });
      throw new ApiError(502, "host_disconnected", "Host is not connected");
    }
    return this.toTerminalSession(session);
  }

  async readTerminalOutput(
    args: ReadTerminalOutputArgs,
  ): Promise<TerminalOutputResponse> {
    const current = getTerminalById(this.options.db, args.terminalId);
    if (!current) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    if (isRunningBrowserTerminalSession(current)) {
      return this.readRunningTerminalOutput({
        gaps: "keep",
        query: args.query,
        session: current,
      });
    }
    if (current.status !== "exited") {
      throw new ApiError(
        409,
        "terminal_output_unavailable",
        TERMINAL_OUTPUT_NOT_RUNNING_MESSAGE,
      );
    }
    const retained = await this.getRetainedOutput(current);
    if (retained === null) {
      throw new ApiError(
        409,
        "terminal_output_unavailable",
        TERMINAL_OUTPUT_DISCARDED_MESSAGE,
      );
    }
    return this.formatRetainedOutput({
      query: args.query,
      session: current,
      chunks: retained,
    });
  }

  async readTerminalPromptScreen(
    terminalId: string,
  ): Promise<TerminalPromptScreen | null> {
    const session = getTerminalById(this.options.db, terminalId);
    if (!session || !isRunningBrowserTerminalSession(session)) return null;
    const { kept, output } = await this.catchUpTerminalScreen(session);
    if (output.status !== "running") return null;
    if (kept) {
      const screen = await this.terminalScreenStates.promptScreen(terminalId);
      if (screen !== null) return screen;
    }
    return this.renderTerminalOutput(session, output, undefined);
  }

  private async catchUpTerminalScreen(session: TerminalSessionRow): Promise<{
    kept: boolean;
    output: TerminalOutputResponse;
  }> {
    const query = { tailBytes: TERMINAL_SCREEN_REPLAY_BYTES };
    const output = isRunningBrowserTerminalSession(session)
      ? await this.readRunningTerminalOutput({ gaps: "drop", query, session })
      : await this.readTerminalOutput({ terminalId: session.id, query });
    const kept = this.terminalScreenStates.catchUp(session.id, {
      chunks: output.chunks,
      nextSeq: output.nextSeq,
      rendered: (seq) =>
        this.frameObservers.has(session.id)
          ? () => this.announceFrame(liveFrame(session.id, seq))
          : undefined,
      truncated: output.truncated,
    });
    return { kept, output };
  }

  private renderTerminalOutput(
    session: TerminalSessionRow,
    output: TerminalOutputResponse,
    lines: number | undefined,
  ) {
    return renderTerminalScreen({
      cols: session.cols,
      lines,
      output,
      rows: session.rows,
      logger: this.options.logger,
    });
  }

  async readTerminalScreen(args: {
    terminalId: string;
    query: TerminalScreenQuery;
  }): Promise<TerminalScreenResponse> {
    const session = getTerminalById(this.options.db, args.terminalId);
    if (!session) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    if (
      args.query.threadId !== undefined &&
      session.threadId !== args.query.threadId
    ) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    if (
      args.query.lines !== undefined &&
      args.query.lines > TERMINAL_SCREEN_MAX_LINES
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        `lines must be at most ${TERMINAL_SCREEN_MAX_LINES}`,
      );
    }
    const { kept, output } = await this.catchUpTerminalScreen(session);
    if (kept && args.query.lines === undefined) {
      const maintained = await this.terminalScreenStates.snapshot(
        args.terminalId,
      );
      if (maintained !== null) return maintained;
    }
    const { solidRows: _solidRows, ...screen } =
      await this.renderTerminalOutput(session, output, args.query.lines);
    return screen;
  }

  private async getRetainedOutput(
    session: TerminalSessionRow,
  ): Promise<TerminalOutputChunk[] | null> {
    await this.waitForTerminalReplay(session.id);
    this.flushRetainedOutput(session.id);
    return getRetainedTerminalOutput(this.options.db, {
      hostId: session.hostId,
      terminalSessionId: session.id,
      now: Date.now(),
    });
  }

  private formatRetainedOutput(args: {
    chunks: TerminalOutputChunk[];
    query: TerminalOutputQuery;
    session: TerminalSessionRow;
  }): TerminalOutputResponse {
    const chunks = args.chunks;
    this.logReplayAttribution({
      path: "output-read/retained",
      callers: ["output-read"],
      daemonSessionId: args.session.daemonSessionId,
      hostId: args.session.hostId,
      processId: process.pid,
      replayBytes: chunks.reduce(
        (bytes, chunk) => bytes + Buffer.byteLength(chunk.dataBase64, "base64"),
        0,
      ),
      replayChunks: chunks.length,
      retainedWriteBytes: 0,
      retainedWriteChunks: 0,
      maxRetainedWriteBatchBytes: 0,
      maxRetainedWriteBatchChunks: 0,
      requestId: null,
      terminalId: args.session.id,
    });
    const nextSeq = (chunks.at(-1)?.seq ?? -1) + 1;
    const bounded = applyTerminalOutputBounds({
      chunks,
      query: args.query,
      replayNextSeq: nextSeq,
      requestedSinceSeq: args.query.sinceSeq ?? 0,
    });
    const lineBounded =
      args.query.lines === undefined
        ? bounded
        : terminalOutputLastLines(bounded, args.query.lines);
    return {
      chunks: lineBounded.chunks,
      nextSeq,
      truncated: bounded.truncated || lineBounded.truncated,
      status: args.session.status,
      exitCode: args.session.exitCode,
      closeReason: args.session.closeReason,
    };
  }

  private readonly frameObservers = new Map<
    string,
    Map<TerminalClientSocket, FrameObserver>
  >();

  private frameCallback(session: TerminalSessionRow, seq: number) {
    if (session.storedFirstLiveFrame && !this.frameObservers.has(session.id))
      return undefined;
    return () => {
      if (this.terminalOutputWritesStopped) return;
      const frame = liveFrame(session.id, seq);
      this.recordFirstLiveFrame(session, frame);
      this.announceFrame(frame);
    };
  }

  private recordFirstLiveFrame(
    session: TerminalSessionRow,
    frame: LiveFrame,
  ): void {
    if (session.storedFirstLiveFrame) return;
    recordFirstTerminalFrame(this.options.db, session.id, {
      seq: frame.seq,
      at: frame.at,
    });
    if (session.threadId !== null) {
      this.options.hub.notifyThread(session.threadId, ["terminals-changed"]);
    }
  }

  private announceFrame(frame: LiveFrame): void {
    const observers = this.frameObservers.get(frame.terminalId);
    if (!observers || this.terminalOutputWritesStopped) return;
    for (const [socket, observer] of observers) {
      if (observer.pending) {
        observer.pending.push(frame);
      } else if (frame.seq >= observer.nextSeq) {
        observers.delete(socket);
        this.sendAttachFrame(socket, frame);
      }
    }
    if (!observers.size) this.frameObservers.delete(frame.terminalId);
  }

  private sendAttachFrame(
    socket: TerminalClientSocket,
    frame: LiveFrame,
  ): void {
    const session = getTerminalById(this.options.db, frame.terminalId);
    if (session) this.recordFirstLiveFrame(session, frame);
    const current = getTerminalById(this.options.db, frame.terminalId);
    if (current)
      this.options.hub.sendTerminalSocketMessage(socket, {
        type: "session-updated",
        session: { ...this.toTerminalSession(current), attachLiveFrame: frame },
      });
  }

  private removeFrameObserver(
    terminalId: string,
    socket: TerminalClientSocket,
  ): void {
    const observers = this.frameObservers.get(terminalId);
    observers?.delete(socket);
    if (!observers?.size) this.frameObservers.delete(terminalId);
  }

  private retainTerminalOutput(
    session: TerminalSessionRow,
    chunk: TerminalOutputChunk,
  ): void {
    const rendered = this.frameCallback(session, chunk.seq);
    if (
      rendered !== undefined &&
      chunk.seq !== 0 &&
      chunk.seq <= TERMINAL_SCREEN_REPLAY_BYTES &&
      !this.terminalScreenStates.has(session.id) &&
      !this.terminalScreenStates.isHistoryUnavailable(session.id) &&
      (!this.activeTerminalReplays.has(session.id) ||
        this.frameObservers.has(session.id))
    ) {
      this.scheduleTerminalScreenStateRebuild(session, chunk.seq);
    }
    const rebuild = this.terminalScreenStateRebuilds.get(session.id);
    if (rebuild === undefined) {
      this.terminalScreenStates.pushBase64(
        session.id,
        session.cols,
        session.rows,
        chunk.seq,
        chunk.dataBase64,
        rendered,
      );
    } else if (!rebuild.cancelled) {
      const bytes = Buffer.byteLength(chunk.dataBase64, "utf8");
      if (
        rebuild.bufferedBytes + bytes >
        TERMINAL_SCREEN_STATE_PENDING_BYTES_LIMIT
      ) {
        rebuild.cancelled = true;
        rebuild.bufferedChunks.length = 0;
        rebuild.bufferedBytes = 0;
      } else {
        rebuild.bufferedChunks.push(chunk);
        rebuild.bufferedBytes += bytes;
      }
    }
    const batches = this.pendingRetainedOutput.get(session.id) ?? [];
    const last = batches.at(-1);
    if (last !== undefined && last.hostId === session.hostId) {
      last.chunks.push(chunk);
    } else {
      batches.push({ hostId: session.hostId, chunks: [chunk] });
    }
    this.pendingRetainedOutput.set(session.id, batches);
    this.scheduleRetainedOutputFlush();
  }

  private logSlowRetainedOutputAppend(
    terminalSessionId: string,
    hostId: string,
    timings: ReturnType<typeof appendRetainedTerminalOutputChunks>,
  ): void {
    if (timings.totalMs < 100) return;
    this.options.logger.info(
      {
        terminalSessionId,
        hostId,
        phasesMs: {
          total: timings.totalMs,
          expiryPrune: timings.expiryPruneMs,
          ownerLookup: timings.ownerLookupMs,
          rowReadParse: timings.rowReadParseMs,
          chunkLoop: timings.chunkLoopMs,
          upsert: timings.upsertMs,
          hostRetention: timings.hostRetentionMs,
        },
        chunkCount: timings.chunkCount,
        inputBytes: timings.inputBytes,
        existingRowBytes: timings.existingRowBytes,
        rowsPruned: timings.rowsPruned,
        hostRowsTrimmed: timings.hostRowsTrimmed,
      },
      "Slow retained terminal output append",
    );
  }

  private scheduleRetainedOutputFlush(): void {
    if (this.terminalOutputWritesStopped) return;
    if (this.retainedOutputFlushTimer !== null) return;
    this.retainedOutputFlushTimer = setTimeout(() => {
      this.retainedOutputFlushTimer = null;
      this.flushAllRetainedOutputForTimer();
    }, RETAINED_OUTPUT_FLUSH_MS);
    this.retainedOutputFlushTimer.unref?.();
  }

  private beginTerminalReplay(terminalSessionId: string): void {
    this.activeTerminalReplays.set(
      terminalSessionId,
      (this.activeTerminalReplays.get(terminalSessionId) ?? 0) + 1,
    );
  }

  private finishTerminalReplay(terminalSessionId: string): void {
    const active = this.activeTerminalReplays.get(terminalSessionId);
    if (active === undefined || active <= 1) {
      this.activeTerminalReplays.delete(terminalSessionId);
      if (this.pendingRetainedOutput.has(terminalSessionId)) {
        this.scheduleRetainedOutputFlush();
      }
      const waiters = this.terminalReplayWaiters.get(terminalSessionId);
      this.terminalReplayWaiters.delete(terminalSessionId);
      if (waiters && waiters.size > 0) {
        setImmediate(() => {
          for (const resolve of waiters) resolve();
        });
      }
      return;
    }
    this.activeTerminalReplays.set(terminalSessionId, active - 1);
  }

  private waitForTerminalReplay(terminalSessionId: string): Promise<void> {
    if (!this.activeTerminalReplays.has(terminalSessionId)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const waiters =
        this.terminalReplayWaiters.get(terminalSessionId) ?? new Set();
      waiters.add(resolve);
      this.terminalReplayWaiters.set(terminalSessionId, waiters);
    });
  }

  private async waitForAllTerminalReplays(): Promise<void> {
    while (this.activeTerminalReplays.size > 0) {
      await Promise.all(
        [...this.activeTerminalReplays.keys()].map((terminalSessionId) =>
          this.waitForTerminalReplay(terminalSessionId),
        ),
      );
    }
  }

  private flushRetainedOutput(
    terminalSessionId: string,
    maxChunks = Number.POSITIVE_INFINITY,
    stopAfterAppend = false,
  ): void {
    if (this.terminalOutputWritesStopped) return;
    if (this.activeTerminalReplays.has(terminalSessionId)) return;
    const batches = this.pendingRetainedOutput.get(terminalSessionId);
    if (batches === undefined) return;
    this.pendingRetainedOutput.delete(terminalSessionId);
    let remainingChunks = maxChunks;
    for (const [index, batch] of batches.entries()) {
      if (remainingChunks <= 0) {
        this.pendingRetainedOutput.set(terminalSessionId, batches.slice(index));
        return;
      }
      const writing = batch.chunks.slice(0, remainingChunks);
      const remainder = batch.chunks.slice(writing.length);
      try {
        const timings = appendRetainedTerminalOutputChunks(this.options.db, {
          hostId: batch.hostId,
          terminalSessionId,
          chunks: writing,
          clock: Date.now,
          measureClock: this.options.retainedOutputMeasureClock,
        });
        this.logSlowRetainedOutputAppend(
          terminalSessionId,
          batch.hostId,
          timings,
        );
        remainingChunks -= writing.length;
        if (
          remainder.length > 0 ||
          (stopAfterAppend && index < batches.length - 1)
        ) {
          this.pendingRetainedOutput.set(terminalSessionId, [
            ...(remainder.length > 0 ? [{ ...batch, chunks: remainder }] : []),
            ...batches.slice(index + 1),
          ]);
          return;
        }
      } catch (error) {
        const unwritten = [
          { ...batch, chunks: [...writing, ...remainder] },
          ...batches.slice(index + 1),
        ];
        let bytes = unwritten.reduce(
          (total, entry) =>
            total +
            entry.chunks.reduce(
              (sum, chunk) =>
                sum + Buffer.byteLength(chunk.dataBase64, "base64"),
              0,
            ),
          0,
        );
        while (bytes > HOST_RETAINED_OUTPUT_BYTES) {
          const oldest = unwritten[0];
          if (
            oldest === undefined ||
            (unwritten.length === 1 && oldest.chunks.length === 1)
          )
            break;
          const dropped = oldest.chunks.shift();
          if (dropped) bytes -= Buffer.byteLength(dropped.dataBase64, "base64");
          if (oldest.chunks.length === 0) unwritten.shift();
        }
        const newer = this.pendingRetainedOutput.get(terminalSessionId) ?? [];
        this.pendingRetainedOutput.set(terminalSessionId, [
          ...unwritten,
          ...newer,
        ]);
        this.scheduleRetainedOutputFlush();
        throw error;
      }
    }
    const session = getTerminalById(this.options.db, terminalSessionId);
    if (session?.status === "exited") {
      markRetainedTerminalOutputExited(
        this.options.db,
        session.id,
        session.hostId,
        Date.now(),
      );
    }
  }

  flushRetainedOutputBeforeClose(signal?: AbortSignal): void | Promise<void> {
    if (signal?.aborted) {
      this.stopTerminalOutputWritesForShutdown(
        signal.reason === "failed" ? "failed" : "timed-out",
      );
      return;
    }
    if (this.activeTerminalReplays.size > 0) {
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: unknown): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          if (error !== undefined) reject(error);
          else resolve();
        };
        const onAbort = (): void => {
          this.stopTerminalOutputWritesForShutdown(
            signal?.reason === "failed" ? "failed" : "timed-out",
          );
          finish();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        void this.waitForAllTerminalReplays().then(
          async () => {
            try {
              if (signal?.aborted)
                this.stopTerminalOutputWritesForShutdown(
                  signal.reason === "failed" ? "failed" : "timed-out",
                );
              else await this.flushRetainedOutputBeforeClose();
              finish();
            } catch (error) {
              finish(error);
            }
          },
          (error: unknown) => finish(error),
        );
      });
    }
    for (
      let attempt = 0;
      attempt < RETAINED_OUTPUT_CLOSE_ATTEMPTS &&
      this.pendingRetainedOutput.size > 0;
      attempt += 1
    ) {
      this.flushAllRetainedOutput();
    }
    if (this.retainedOutputFlushTimer !== null) {
      clearTimeout(this.retainedOutputFlushTimer);
      this.retainedOutputFlushTimer = null;
    }
    for (const [terminalId, batches] of this.pendingRetainedOutput) {
      this.options.logger.error(
        {
          terminalId,
          chunks: batches.reduce(
            (total, batch) => total + batch.chunks.length,
            0,
          ),
        },
        "Lost retained terminal output at shutdown",
      );
    }
    this.pendingRetainedOutput.clear();
    this.clearAttributedAttachFailures();
  }

  private stopTerminalOutputWritesForShutdown(
    reason: "failed" | "timed-out" = "timed-out",
  ): void {
    if (this.terminalOutputWritesStopped) return;
    this.terminalOutputWritesStopped = true;
    this.clearAttributedAttachFailures();
    if (this.retainedOutputFlushTimer !== null) {
      clearTimeout(this.retainedOutputFlushTimer);
      this.retainedOutputFlushTimer = null;
    }
    const terminalIds = new Set([
      ...this.pendingRetainedOutput.keys(),
      ...this.activeTerminalReplays.keys(),
      ...this.pendingHolderOutput.keys(),
    ]);
    const terminals = [...terminalIds].map((terminalId) => ({
      terminalId,
      chunks:
        (this.pendingRetainedOutput.get(terminalId) ?? []).reduce(
          (total, batch) => total + batch.chunks.length,
          0,
        ) + (this.pendingHolderOutput.get(terminalId)?.chunks.length ?? 0),
      replayActive: this.activeTerminalReplays.has(terminalId),
    }));
    this.options.logger.warn(
      { terminals },
      reason === "failed"
        ? "Terminal output shutdown flush failed; pending output was not written"
        : "Terminal output shutdown flush timed out; pending output was not written",
    );
    this.pendingRetainedOutput.clear();
    for (const terminalId of this.terminalScreenStateRebuilds.keys()) {
      this.cancelTerminalScreenStateRebuild(terminalId);
    }
    for (const pending of this.pendingHolderOutput.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingHolderOutput.clear();
    for (const timer of this.setupCueTimers.values()) clearTimeout(timer);
    this.setupCueTimers.clear();
    this.terminalScreenStates.dispose();
    this.boundedReplay.clear();
  }

  flushAllRetainedOutput(): void {
    this.flushRetainedOutputBatches([...this.pendingRetainedOutput.keys()]);
  }

  private flushAllRetainedOutputForTimer(): void {
    const started = (this.options.retainedOutputTimerClock ?? Date.now)();
    const terminalSessionIds = [...this.pendingRetainedOutput.keys()];
    if (
      !this.terminalOutputWritesStopped &&
      terminalSessionIds.some((id) => !this.activeTerminalReplays.has(id))
    ) {
      const pendingBeforePass = new Map(this.pendingRetainedOutput);
      try {
        this.options.db.$client
          .transaction(() =>
            this.flushRetainedOutputTimerPass(terminalSessionIds, started),
          )
          .immediate();
      } catch (error) {
        this.pendingRetainedOutput.clear();
        for (const [terminalSessionId, batches] of pendingBeforePass) {
          this.pendingRetainedOutput.set(terminalSessionId, batches);
        }
        this.options.logger.warn(
          { error, terminalIds: terminalSessionIds },
          "Failed to retain terminal output",
        );
      }
    }
    if (
      [...this.pendingRetainedOutput.keys()].some(
        (id) => !this.activeTerminalReplays.has(id),
      )
    ) {
      if (!this.retainedOutputContinuationScheduled) {
        this.retainedOutputContinuationScheduled = true;
        (this.options.retainedOutputTimerScheduler ?? setImmediate)(() => {
          this.retainedOutputContinuationScheduled = false;
          this.flushAllRetainedOutputForTimer();
        });
      }
    }
  }

  private flushRetainedOutputTimerPass(
    terminalSessionIds: string[],
    started: number,
  ): void {
    let appended = false;
    for (const terminalSessionId of terminalSessionIds) {
      if (
        appended &&
        (this.options.retainedOutputTimerClock ?? Date.now)() - started >=
          RETAINED_OUTPUT_TIMER_BUDGET_MS
      )
        break;
      if (this.activeTerminalReplays.has(terminalSessionId)) continue;
      try {
        this.flushRetainedOutput(
          terminalSessionId,
          RETAINED_OUTPUT_TIMER_SLICE_CHUNKS,
          true,
        );
      } catch (error) {
        this.options.logger.warn(
          { error, terminalId: terminalSessionId },
          "Failed to retain terminal output",
        );
      }
      appended = true;
    }
  }

  private flushRetainedOutputBatches(terminalSessionIds: string[]): void {
    for (const terminalSessionId of terminalSessionIds) {
      try {
        this.flushRetainedOutput(terminalSessionId);
      } catch (error) {
        this.options.logger.warn(
          { error, terminalId: terminalSessionId },
          "Failed to retain terminal output",
        );
      }
    }
  }

  private async readRunningTerminalOutput(
    args: ReadRunningTerminalOutputArgs,
  ): Promise<TerminalOutputResponse> {
    try {
      const replay = await this.requestTerminalOutputReplay({
        daemonSessionId: args.session.daemonSessionId,
        query: args.query,
        session: args.session,
      });
      const retained = (await this.getRetainedOutput(args.session)) ?? [];
      const chunksBySequence = new Map<number, TerminalOutputChunk>();
      for (const chunk of retained) chunksBySequence.set(chunk.seq, chunk);
      for (const chunk of replay.chunks) chunksBySequence.set(chunk.seq, chunk);
      const sinceSeq = args.query.sinceSeq ?? 0;
      const unbroken = unbrokenRun(chunksBySequence, replay.nextSeq);
      const replayed = new Set(replay.chunks.map((chunk) => chunk.seq));
      const chunks = [...chunksBySequence.values()]
        .filter(
          (chunk) =>
            chunk.seq >= sinceSeq &&
            (args.gaps === "keep" ||
              replayed.has(chunk.seq) ||
              (chunk.seq >= unbroken.start && chunk.seq < unbroken.end)),
        )
        .sort((left, right) => left.seq - right.seq);
      const nextSeq = Math.max(replay.nextSeq, (chunks.at(-1)?.seq ?? -1) + 1);
      const bounded = applyTerminalOutputBounds({
        chunks,
        query: args.query,
        replayNextSeq: nextSeq,
        requestedSinceSeq: args.query.sinceSeq ?? 0,
      });
      const output: TerminalOutputResponse = {
        chunks: bounded.chunks,
        nextSeq,
        truncated:
          bounded.truncated ||
          (args.gaps === "drop" && unbroken.start > sinceSeq),
        status: replay.status,
        exitCode: replay.exitCode,
        closeReason: replay.closeReason,
      };
      if (args.query.lines === undefined) return output;
      const lineBounded = terminalOutputLastLines(output, args.query.lines);
      return {
        ...output,
        chunks: lineBounded.chunks,
        truncated: output.truncated || lineBounded.truncated,
      };
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        error.body.code !== "terminal_exited"
      ) {
        throw error;
      }
      const exited = getTerminalById(this.options.db, args.session.id);
      if (exited?.status !== "exited") {
        throw error;
      }
      return this.readExitedTerminalOutput({
        query: args.query,
        session: exited,
      });
    }
  }

  private async readExitedTerminalOutput(
    args: ReadExitedTerminalOutputArgs,
  ): Promise<TerminalOutputResponse> {
    const retained = await this.getRetainedOutput(args.session);
    if (retained === null) {
      throw new ApiError(
        409,
        "terminal_output_unavailable",
        TERMINAL_OUTPUT_DISCARDED_MESSAGE,
      );
    }
    return this.formatRetainedOutput({
      chunks: retained,
      query: args.query,
      session: args.session,
    });
  }

  private async requestTerminalOutputReplay(
    args: RequestTerminalOutputReplayArgs,
  ): Promise<TerminalOutputResponse> {
    const requestId = randomUUID();
    const pendingReplayKey = terminalRpcKey(
      args.daemonSessionId,
      args.session.id,
      requestId,
    );
    const pendingReplay = this.pendingOutputReads.claim({
      daemonSessionId: args.daemonSessionId,
      requestId,
      rpcKey: pendingReplayKey,
      terminalId: args.session.id,
    }).promise;
    const sent = this.options.hub.sendDaemonSessionMessage(
      args.daemonSessionId,
      {
        type: "terminal.attach",
        requestId,
        terminalId: args.session.id,
        sinceSeq: this.outputSequenceRebase.toDaemon(
          args.session.id,
          args.query.sinceSeq ?? 0,
        ),
        tailBytes: args.query.tailBytes ?? TERMINAL_SCROLLBACK_MAX_BYTES,
      },
    );
    if (!sent) {
      this.pendingOutputReads.cancel(pendingReplayKey);
      this.disconnectDaemonSessionTerminals({
        daemonSessionId: args.daemonSessionId,
      });
      throw new ApiError(502, "host_disconnected", "Host is not connected");
    }

    const requestedSinceSeq = args.query.sinceSeq ?? 0;
    const replay = await pendingReplay;
    const bounded = applyTerminalOutputBounds({
      chunks: replay.chunks.map(toTerminalOutputChunk),
      query: args.query,
      replayNextSeq: replay.nextSeq,
      requestedSinceSeq,
    });
    const output = {
      chunks: bounded.chunks,
      nextSeq: replay.nextSeq,
      truncated: bounded.truncated,
      status: args.session.status,
      exitCode: args.session.exitCode,
      closeReason: args.session.closeReason,
    };
    if (args.query.lines === undefined) return output;
    const lineBounded = terminalOutputLastLines(output, args.query.lines);
    return {
      ...output,
      chunks: lineBounded.chunks,
      truncated: output.truncated || lineBounded.truncated,
    };
  }

  closeDeletedThreadTerminals(args: CloseDeletedThreadTerminalsArgs): void {
    this.closeThreadTerminalsForLifecycle({
      threadId: args.threadId,
      closeReason: "thread-deleted",
      message: "Terminal session closed because the thread was deleted",
    });
  }

  closeArchivedThreadTerminals(args: CloseArchivedThreadTerminalsArgs): void {
    this.closeThreadTerminalsForLifecycle({
      threadId: args.threadId,
      closeReason: "thread-archived",
      message: "Terminal session closed because the thread was archived",
    });
  }

  closeDestroyedEnvironmentTerminals(
    args: CloseDestroyedEnvironmentTerminalsArgs,
  ): void {
    const currentSessions = listTerminalSessions(this.options.db, {
      scope: { environmentId: args.environmentId, kind: "environment" },
      visible: false,
    });
    this.requestTerminalCloses({
      closeReason: "environment-destroyed",
      sessions: currentSessions,
    });
    const exitedSessions = updateTerminalSessions(this.options.db, {
      scope: {
        environmentId: args.environmentId,
        kind: "environment",
        statuses: NON_TERMINAL_SESSION_STATUSES,
      },
      update: { closeReason: "environment-destroyed", kind: "exit" },
    });
    this.publishLifecycleTerminalExitsForSessions({
      currentSessions,
      exitedSessions,
      message: "Terminal session closed because the environment was destroyed",
    });
  }

  closeRemovedHostTerminals(args: CloseRemovedHostTerminalsArgs): void {
    const currentSessions = listTerminalSessions(this.options.db, {
      scope: { hostId: args.hostId, kind: "host" },
      visible: false,
    });
    const exitedSessions = updateTerminalSessions(this.options.db, {
      scope: {
        hostId: args.hostId,
        kind: "host",
        statuses: NON_TERMINAL_SESSION_STATUSES,
      },
      update: { closeReason: "host-removed", kind: "exit" },
    });
    this.publishLifecycleTerminalExitsForSessions({
      currentSessions,
      exitedSessions,
      message: "Terminal session closed because the machine was removed",
    });
  }

  async reconcileDisconnectedHostTerminals(
    args: ReconcileDisconnectedHostTerminalsArgs,
  ): Promise<void> {
    if (this.terminalOutputWritesStopped) return;
    this.deliverPendingDaemonCloses(args);
    const openedInstanceId =
      getSessionById(this.options.db, { sessionId: args.daemonSessionId })
        ?.instanceId ?? null;
    const disconnected = listTerminalSessions(this.options.db, {
      scope: { hostId: args.hostId, kind: "host", statuses: ["disconnected"] },
      visible: false,
    });
    for (const session of disconnected) {
      const ownerInstanceId =
        session.daemonSessionId === null
          ? null
          : (getSessionById(this.options.db, {
              sessionId: session.daemonSessionId,
            })?.instanceId ?? null);
      if (openedInstanceId === null) continue;
      const daemonRestarted = ownerInstanceId !== openedInstanceId;
      if (daemonRestarted && !session.holderBacked) {
        continue;
      }
      const wasHolderBacked = session.holderBacked;
      if (daemonRestarted) {
        const retained = await this.getRetainedOutput(session);
        if (this.terminalOutputWritesStopped) return;
        this.outputSequenceRebase.setBase(
          session.id,
          (retained?.at(-1)?.seq ?? -1) + 1,
        );
      }
      const reconnected = updateTerminalSession(this.options.db, {
        scope: {
          kind: "terminal",
          statuses: ["disconnected"],
          terminalId: session.id,
        },
        update: {
          daemonSessionId: args.daemonSessionId,
          kind: "reconnect",
          ...(daemonRestarted ? { resetHolderBacked: true } : {}),
        },
      });
      if (!reconnected) {
        continue;
      }
      this.scheduleTerminalScreenStateRebuild(reconnected);
      this.options.logger.info(
        { terminalId: reconnected.id, sessionId: args.daemonSessionId },
        "Terminal session reattached to reconnected daemon",
      );
      this.notifyTerminalSessionChanged(reconnected);
      this.options.hub.sendTerminalClientMessage(reconnected.id, {
        type: "session-updated",
        session: this.toTerminalSession(reconnected),
      });
      if (daemonRestarted) {
        const target: TerminalLaunchTarget =
          reconnected.environmentId === null
            ? {
                kind: "host_path",
                hostId: reconnected.hostId,
                cwd: reconnected.initialCwd,
              }
            : {
                kind: "environment",
                environmentId: reconnected.environmentId,
              };
        const launchTarget = this.resolveTerminalLaunchTarget(target);
        const environment =
          launchTarget.environmentId === null
            ? null
            : requireEnvironment(this.options.db, launchTarget.environmentId);
        const requestId = randomUUID();
        const contributedEnv = mergeHostAndProviderEnvironment(
          await resolveHostEnvironment(this.options, {
            hostId: launchTarget.hostId,
            projectId: environment?.projectId ?? null,
          }),
          [],
        );
        if (wasHolderBacked) {
          contributedEnv.push({
            name: "BB_TERMINAL_HOLDER_REATTACH_ONLY",
            value: "1",
            source: { core: "machine-environment" },
            reason: "Attach the existing shell holder after daemon reconnect",
            recordValue: false,
          });
        }
        const openMessage: HostDaemonServerWsMessage = {
          type: "terminal.open",
          ...(reconnected.defaultColors
            ? { defaultColors: reconnected.defaultColors }
            : reconnected.threadId !== null &&
                getNativeTerminalThread(this.options.db, reconnected.threadId)
                  ?.terminalSessionId === reconnected.id
              ? { defaultColors: TERMINAL_DEFAULT_COLORS.dark }
              : {}),
          contributedEnv,
          requestId,
          terminalId: reconnected.id,
          ...(reconnected.threadId === null
            ? {}
            : { threadId: reconnected.threadId }),
          target: launchTarget.daemonTarget,
          cwd: reconnected.initialCwd,
          cols: reconnected.cols,
          rows: reconnected.rows,
          start: DEFAULT_TERMINAL_START,
        };
        const rpcKey = terminalRpcKey(
          args.daemonSessionId,
          reconnected.id,
          requestId,
        );
        const pendingOpen = this.pendingOpens.claim({
          daemonSessionId: args.daemonSessionId,
          requestId,
          rpcKey,
          terminalId: reconnected.id,
        }).promise;
        if (wasHolderBacked) this.pendingHolderMarkers.add(reconnected.id);
        if (
          !this.options.hub.sendDaemonSessionMessage(
            args.daemonSessionId,
            openMessage,
          )
        ) {
          this.flushPendingHolderOutput(reconnected.id);
          this.pendingOpens.cancel(rpcKey);
        } else {
          void pendingOpen.catch(() => {
            if (this.terminalOutputWritesStopped) return;
            const current = getTerminalById(this.options.db, reconnected.id);
            if (
              !current ||
              current.status !== "running" ||
              current.daemonSessionId !== args.daemonSessionId
            ) {
              return;
            }
            const exited = updateTerminalSession(this.options.db, {
              scope: {
                kind: "terminal",
                statuses: ["running"],
                terminalId: current.id,
              },
              update: { closeReason: "daemon-disconnect", kind: "exit" },
            });
            if (exited !== null) {
              this.notifyExitedTerminalSession({
                session: exited,
                code: "host_disconnected",
                message: "Host disconnected from terminal session",
              });
            }
          });
        }
      } else {
        this.requestTerminalCatchUp({
          daemonSessionId: args.daemonSessionId,
          terminalId: reconnected.id,
        });
      }
    }

    const exitedSessions = updateTerminalSessions(this.options.db, {
      scope: {
        hostId: args.hostId,
        kind: "host",
        statuses: ["disconnected"],
      },
      update: { closeReason: "daemon-disconnect", kind: "exit" },
    });
    for (const session of exitedSessions) {
      this.options.hub.sendDaemonSessionMessage(args.daemonSessionId, {
        type: "terminal.close",
        terminalId: session.id,
        reason: "daemon-disconnect",
      });
      this.notifyExitedTerminalSession({
        session,
        code: "host_disconnected",
        message: "Host disconnected from terminal session",
      });
    }
  }

  resolveRunningTerminalRoute(terminalId: string): {
    daemonSessionId: string;
    holderMarkerPending: boolean;
    sequenceBase: number;
    terminalId: string;
  } | null {
    const current = getTerminalById(this.options.db, terminalId);
    if (
      !current ||
      this.nativeIdleReapInFlight(terminalId, current) ||
      current.status !== "running" ||
      current.daemonSessionId === null
    ) {
      return null;
    }
    return {
      daemonSessionId: current.daemonSessionId,
      holderMarkerPending: this.pendingHolderMarkers.has(current.id),
      sequenceBase: this.outputSequenceRebase.toServer(current.id, 0),
      terminalId: current.id,
    };
  }

  markDirectOutputSocket(socket: TerminalClientSocket): void {
    this.directOutputSockets.add(socket);
  }

  setDirectTerminalViewerCheck(
    hasViewer: (terminalId: string) => boolean,
  ): void {
    this.hasDirectTerminalViewer = hasViewer;
  }

  claimNativeIdleReap(terminalId: string, token: string): boolean {
    if (
      this.options.hub.hasTerminalClients(terminalId) ||
      this.frameObservers.has(terminalId) ||
      this.hasDirectTerminalViewer?.(terminalId) === true
    )
      return false;
    const now = Date.now();
    const claimed = updateTerminalSession(this.options.db, {
      now,
      scope: { kind: "terminal", terminalId },
      update: { kind: "claim-native-idle-reap", token, until: now + 15_000 },
    });
    if (claimed === null) return false;
    this.nativeIdleReapInFlight(terminalId, claimed);
    return true;
  }

  updateNativeIdleReap(
    terminalId: string,
    token: string,
    phase: "commit" | "release",
  ): boolean {
    const updated = updateTerminalSession(this.options.db, {
      scope: { kind: "terminal", terminalId },
      update: {
        kind:
          phase === "commit" ? "commit-native-idle-reap" : "release-native-idle-reap",
        token,
      },
    });
    if (updated === null) return false;
    this.nativeIdleReapInFlight(terminalId, updated);
    return true;
  }

  nativeIdleReapInFlight(
    terminalId: string,
    current = getTerminalById(this.options.db, terminalId),
  ): Promise<void> | null {
    const token = current?.nativeIdleReapToken ?? null;
    const remaining =
      current?.nativeIdleReapUntil == null
        ? null
        : current.nativeIdleReapUntil - Date.now();
    const pending = this.nativeIdleReaps.get(terminalId);
    if (token === null || (remaining !== null && remaining <= 0)) {
      pending?.settle();
      return null;
    }
    if (pending?.token === token) {
      if (remaining === null) pending.cancelExpiry();
      return pending.settled;
    }
    pending?.settle();
    let resolve!: () => void;
    const settled = new Promise<void>((done) => {
      resolve = done;
    });
    const cancelExpiry = () => {
      if (expiry !== null) clearTimeout(expiry);
    };
    const settle = () => {
      cancelExpiry();
      this.nativeIdleReaps.delete(terminalId);
      resolve();
    };
    const expiry = remaining === null ? null : setTimeout(settle, remaining);
    expiry?.unref();
    this.nativeIdleReaps.set(terminalId, { token, settled, settle, cancelExpiry });
    return settled;
  }

  setDaemonSessionDirectOutput(args: {
    daemonSessionId: string;
    enabled: boolean;
  }): void {
    const enabled = this.directOutputSessionIds.has(args.daemonSessionId);
    if (enabled === args.enabled) {
      return;
    }
    if (args.enabled) {
      this.directOutputSessionIds.add(args.daemonSessionId);
    } else {
      this.directOutputSessionIds.delete(args.daemonSessionId);
    }
    this.closeDaemonSessionBrowserTerminals({
      code: 1013,
      daemonSessionId: args.daemonSessionId,
      reason: "terminal-output-path-changed",
    });
  }

  recordDirectTerminalOutputBatch(args: {
    chunks: TerminalOutputChunk[];
    daemonSessionId: string;
    terminalId: string;
  }): void {
    if (this.terminalOutputWritesStopped) return;
    const current = getTerminalById(this.options.db, args.terminalId);
    if (
      !current ||
      (current.status !== "running" && current.status !== "exited") ||
      (current.status === "running" &&
        current.daemonSessionId !== args.daemonSessionId) ||
      (current.status === "exited" &&
        (current.daemonSessionId !== args.daemonSessionId ||
          !this.directOutputSessionIds.has(args.daemonSessionId)))
    ) {
      return;
    }
    for (const rawChunk of args.chunks) {
      const chunks = this.stripHolderMarkersFromDataPlaneOutput(
        args.terminalId,
        rawChunk,
      );
      for (const chunk of chunks) {
        if (current.status === "running") {
          this.outputFlow.recordOutput(
            args.terminalId,
            args.daemonSessionId,
            chunk.seq,
          );
        }
        this.retainTerminalOutput(current, chunk);
      }
    }
    if (current.status === "exited") {
      this.flushRetainedOutput(current.id);
      markRetainedTerminalOutputExited(
        this.options.db,
        current.id,
        current.hostId,
        Date.now(),
      );
    }
  }

  stripHolderMarkersFromDataPlaneOutput(
    terminalId: string,
    chunk: TerminalOutputChunk,
  ): TerminalOutputChunk[] {
    if (!this.pendingHolderMarkers.has(terminalId)) return [chunk];
    let state = this.dataPlaneHolderOutput.get(terminalId);
    if (state === undefined) {
      state = { chunks: [], data: [], releasedPrefix: null };
      this.dataPlaneHolderOutput.set(terminalId, state);
    }
    const inspection = inspectTerminalHolderMarker(
      Buffer.concat([...state.data, Buffer.from(chunk.dataBase64, "base64")]),
    );
    const stripped = stripHolderMarkerChunks(chunk, state);
    if (state.chunks.length === 0) {
      this.pendingHolderMarkers.delete(terminalId);
      this.dataPlaneHolderOutput.delete(terminalId);
      if (
        inspection.kind === "complete" &&
        inspection.terminalId === terminalId
      ) {
        updateTerminalSession(this.options.db, {
          scope: {
            kind: "terminal",
            statuses: ["starting", "running"],
            terminalId,
          },
          update: { kind: "holder-backed" },
        });
      }
    }
    return stripped;
  }

  private closeDaemonSessionBrowserTerminals(args: {
    code: number;
    daemonSessionId: string;
    reason: string;
  }): void {
    const sessions = listTerminalSessions(this.options.db, {
      scope: { daemonSessionId: args.daemonSessionId, kind: "daemon" },
      visible: true,
    });
    for (const session of sessions) {
      const closed = this.options.hub.closeTerminalClients(
        session.id,
        args.code,
        args.reason,
      );
      for (const socket of closed) {
        this.outputFlow.removeClient(session.id, socket);
      }
    }
  }

  recordDirectTerminalInput(terminalId: string): void {
    const current = getTerminalById(this.options.db, terminalId);
    if (current?.status !== "running") {
      return;
    }
    const markedInput = markTerminalUserInput(this.options.db, current);
    if (markedInput) {
      this.notifyTerminalSessionChanged(markedInput);
      this.options.hub.sendTerminalClientMessage(markedInput.id, {
        type: "session-updated",
        session: this.toTerminalSession(markedInput),
      });
    }
    this.clearTerminalAttention(current.id);
    emitPluginTerminalInput(this.toTerminalSession(markedInput ?? current));
  }

  attachBrowserTerminal(args: AttachBrowserTerminalArgs): void {
    const reaping = this.nativeIdleReapInFlight(args.terminalId);
    if (reaping !== null) {
      this.awaitingNativeIdleReap.add(args.socket);
      void reaping.then(() => {
        if (!this.awaitingNativeIdleReap.delete(args.socket)) return;
        try {
          this.attachBrowserTerminal(args);
        } catch (error) {
          this.sendTerminalSocketError({
            socket: args.socket,
            code:
              error instanceof ApiError
                ? error.body.code
                : "terminal_attach_failed",
            message: error instanceof Error ? error.message : String(error),
          });
          args.socket.close(1013, "attach-failed");
        }
      });
      return;
    }
    if (args.rawReplay) this.rawReplaySockets.add(args.socket);
    if (args.outputAcks) {
      this.outputAckSocketVisibility.set(args.socket, true);
    }
    if (args.resizeAcks) {
      this.resizeAckSockets.add(args.socket);
      this.options.hub.sendTerminalSocketMessage(args.socket, {
        type: "features",
        resizeAcks: true,
      });
    }
    if (args.resizeSeqEcho) {
      this.resizeSeqEchoSockets.add(args.socket);
    }
    const current = this.getBrowserTerminalSession({
      ...args,
      reportMissing: false,
    });
    if (!current) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }

    const session = this.toTerminalSession(current);
    if (current.status === "disconnected") {
      this.attributeEmptyAttach(current, args.socket, "disconnected");
      this.holdBrowserTerminalForReattach({
        handoffOwnerToken: args.handoffOwnerToken,
        session,
        sinceSeq: args.sinceSeq,
        socket: args.socket,
      });
      return;
    }
    if (current.status !== "running" || current.daemonSessionId === null) {
      this.attributeEmptyAttach(current, args.socket, "inactive");
      this.options.hub.sendTerminalSocketMessage(args.socket, {
        type: "attached",
        session,
        replayStartSeq: 0,
        nextSeq: 0,
      });
      if (current.status === "exited") {
        this.options.hub.sendTerminalSocketMessage(args.socket, {
          type: "exited",
          session,
        });
      } else {
        this.sendTerminalSocketError({
          socket: args.socket,
          code: "terminal_not_running",
          message: "Terminal session is not running",
        });
      }
      return;
    }

    if (
      !this.directOutputSockets.has(args.socket) &&
      !this.directOutputSessionIds.has(current.daemonSessionId)
    ) {
      this.outputFlow.subscribe(
        current.id,
        args.socket,
        current.daemonSessionId,
      );
    }
    const requestId = randomUUID();
    const pendingAttach: PendingTerminalAttachKey = {
      frameObserver: { pending: [] },
      requestedAt: this.markReplayStage("daemon-requested", {
        terminalId: current.id,
        requestId,
      }),
      handoffOwnerToken: args.handoffOwnerToken,
      daemonSessionId: current.daemonSessionId,
      requestId,
      rpcKey: terminalRpcKey(current.daemonSessionId, current.id, requestId),
      socket: args.socket,
      terminalId: current.id,
      sinceSeq: args.sinceSeq,
    };
    const observers =
      this.frameObservers.get(current.id) ??
      new Map<TerminalClientSocket, FrameObserver>();
    observers.set(args.socket, pendingAttach.frameObserver);
    this.frameObservers.set(current.id, observers);
    void this.pendingAttaches.claim(pendingAttach).promise.catch(() => {
      if (observers.get(args.socket) !== pendingAttach.frameObserver) return;
      this.removeFrameObserver(current.id, args.socket);
    });
    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      {
        type: "terminal.attach",
        requestId,
        terminalId: current.id,
        sinceSeq: this.outputSequenceRebase.toDaemon(current.id, args.sinceSeq),
        tailBytes: TERMINAL_SCROLLBACK_MAX_BYTES,
      },
    );
    if (!sent) {
      this.pendingAttaches.cancel(pendingAttach.rpcKey);
      this.removeFrameObserver(current.id, args.socket);
      this.attributeFailedAttach(pendingAttach, "send-failed");
      this.holdBrowserTerminalForReattach({
        handoffOwnerToken: args.handoffOwnerToken,
        session,
        sinceSeq: args.sinceSeq,
        socket: args.socket,
      });
      this.disconnectDaemonSessionTerminals({
        daemonSessionId: current.daemonSessionId,
      });
    }
  }

  private holdBrowserTerminalForReattach(args: {
    handoffOwnerToken?: string;
    session: TerminalSession;
    sinceSeq: number;
    socket: TerminalClientSocket;
  }): void {
    this.options.hub.registerTerminalClient(args.session.id, args.socket);
    this.options.hub.linkDeviceHandoffTerminalAttachment(
      args.handoffOwnerToken,
      args.session.id,
      args.socket,
    );
    this.flushRetainedOutput(args.session.id);
    const chunks = (
      getRetainedTerminalOutput(this.options.db, {
        hostId: args.session.hostId,
        terminalSessionId: args.session.id,
        now: Date.now(),
      }) ?? []
    ).filter((chunk) => chunk.seq >= args.sinceSeq);
    const nextSeq = Math.max(args.sinceSeq, (chunks.at(-1)?.seq ?? -1) + 1);
    if (!this.directOutputSockets.has(args.socket)) {
      this.outputFlow.subscribe(args.session.id, args.socket, null);
    }
    this.setOutputFlowClientState(args.session.id, args.socket, nextSeq);
    this.setForwardedNextSeq(
      args.session.id,
      Math.max(
        this.forwardedNextSeqByTerminalId.get(args.session.id) ?? 0,
        nextSeq,
      ),
      args.session.threadId,
    );
    this.options.hub.sendTerminalSocketMessage(args.socket, {
      type: "attached",
      session: args.session,
      replayStartSeq: args.sinceSeq,
      nextSeq,
    });
    this.options.hub.sendTerminalReplay(args.socket, chunks);
  }

  detachBrowserTerminal(args: DetachBrowserTerminalArgs): void {
    this.awaitingNativeIdleReap.delete(args.socket);
    this.options.hub.unregisterTerminalClient(args.terminalId, args.socket);
    this.removeFrameObserver(args.terminalId, args.socket);
    this.outputFlow.removeClient(args.terminalId, args.socket);
    if (!this.options.hub.hasTerminalClients(args.terminalId)) {
      this.forwardedNextSeqByTerminalId.delete(args.terminalId);
    }
    this.pendingAttaches.failAllMatching(
      (pending) =>
        pending.terminalId === args.terminalId &&
        pending.socket === args.socket,
      TERMINAL_ATTACH_CANCELLED,
    );
    this.applySharedTerminalSize({
      socket: null,
      terminalId: args.terminalId,
    });
  }

  sharedBrowserTerminalSize(
    terminalId: string,
  ): { cols: number; rows: number } | null {
    return this.options.hub.terminalSharedSize(terminalId, Date.now());
  }

  handleBrowserTerminalMessage(args: HandleBrowserTerminalMessageArgs): void {
    switch (args.message.type) {
      case "ping":
        this.options.hub.sendTerminalSocketMessage(args.socket, {
          type: "pong",
        });
        this.options.hub.recordTerminalClientHeartbeat(
          args.terminalId,
          args.socket,
          Date.now(),
        );
        this.applySharedTerminalSize(args);
        return;
      case "input":
        this.forwardBrowserTerminalInput(args);
        return;
      case "resize":
        this.resizeBrowserTerminal(args);
        return;
      case "ack":
        this.outputFlow.acknowledge(
          args.terminalId,
          args.socket,
          args.message.nextSeq,
        );
        return;
      case "visibility":
        if (this.outputAckSocketVisibility.has(args.socket)) {
          this.outputAckSocketVisibility.set(args.socket, args.message.visible);
        }
        this.outputFlow.setVisible(
          args.terminalId,
          args.socket,
          args.message.visible,
        );
        this.options.hub.recordTerminalClientVisibility(
          args.terminalId,
          args.socket,
          args.message.visible,
          Date.now(),
        );
        this.applySharedTerminalSize(args);
        return;
    }
  }

  refuseDaemonTerminalOpen(args: RefuseDaemonTerminalOpenArgs): void {
    this.pendingOpens.fail(
      terminalResponseRpcKey(args.sessionId, args.message),
      serverMovingError(),
    );
  }

  handleDaemonTerminalMessage(
    args: HandleDaemonTerminalMessageArgs,
  ): void | Promise<void> {
    if (this.terminalOutputWritesStopped) return;
    switch (args.message.type) {
      case "heartbeat":
        return;
      case "terminal.attention": {
        const session = getTerminalById(
          this.options.db,
          args.message.terminalId,
        );
        if (
          session?.daemonSessionId !== args.sessionId ||
          session.status !== "running"
        ) {
          return;
        }
        this.recordTerminalAttention({
          source: "daemon",
          terminalId: session.id,
          seq: args.message.seq,
          kind: args.message.kind,
          ...(args.message.title === undefined
            ? {}
            : { title: args.message.title }),
          ...(args.message.body === undefined
            ? {}
            : { body: args.message.body }),
        });
        return;
      }
      case "terminal.opened":
        this.pendingOpens.settle(
          terminalResponseRpcKey(args.sessionId, args.message),
          args.message,
        );
        return;
      case "terminal.error":
        const rpcKey = terminalResponseRpcKey(args.sessionId, args.message);
        this.pendingOpens.fail(
          rpcKey,
          new ApiError(
            502,
            args.message.code,
            `Terminal failed to open: ${args.message.message}`,
          ),
        );
        this.pendingAttaches.fail(
          rpcKey,
          new ApiError(502, args.message.code, args.message.message),
        );
        this.pendingOutputReads.fail(
          rpcKey,
          new ApiError(
            502,
            args.message.code,
            `Terminal output read failed: ${args.message.message}`,
          ),
        );
        return;
      case "terminal.exited":
        this.nativeTerminalRepaintsOnAttach.delete(args.message.terminalId);
        const current = getTerminalById(
          this.options.db,
          args.message.terminalId,
        );
        if (
          current &&
          current.status === "exited" &&
          current.hostId === args.hostId
        ) {
          takePendingTerminalDaemonClose(this.options.db, current.id);
        }
        if (
          !current ||
          current.hostId !== args.hostId ||
          current.daemonSessionId !== args.sessionId
        ) {
          if (
            current &&
            (current.status !== "exited" || current.hostId !== args.hostId)
          ) {
            this.options.logger.warn(
              {
                hostId: args.hostId,
                ownerHostId: current.hostId,
                terminalId: current.id,
              },
              "Ignoring terminal exit from a non-owner host",
            );
          }
          return;
        }
        if (
          current.status === "running" &&
          this.directOutputSessionIds.has(args.sessionId)
        ) {
          this.flushPendingHolderOutput(current.id);
          void this.requestTerminalOutputReplay({
            daemonSessionId: args.sessionId,
            query: { sinceSeq: 0, tailBytes: TERMINAL_SCROLLBACK_MAX_BYTES },
            session: current,
          })
            .catch((error: unknown) => {
              this.options.logger.warn(
                { err: error, terminalId: current.id },
                "Final terminal output replay failed after exit",
              );
            })
            .finally(() => this.finalizeTerminalExit(args));
          return;
        }
        this.flushPendingHolderOutput(current.id);
        this.finalizeTerminalExit(args);
        return;
      case "terminal.output": {
        this.outputFlow.recordOutput(
          args.message.terminalId,
          args.sessionId,
          args.message.chunk.seq,
        );
        const current = getTerminalById(
          this.options.db,
          args.message.terminalId,
        );
        if (
          !current ||
          current.hostId !== args.hostId ||
          current.daemonSessionId !== args.sessionId
        ) {
          if (current) {
            this.options.logger.warn(
              {
                hostId: args.hostId,
                ownerHostId: current.hostId,
                terminalId: current.id,
              },
              "Ignoring terminal output from a non-owner host",
            );
          }
          return;
        }
        if (
          this.bufferPendingHolderOutput(args.sessionId, args.message, current)
        ) {
          return;
        }
        this.processTerminalOutputChunk(
          args.sessionId,
          args.message,
          current,
          args.message.chunk,
        );
        return;
      }
      case "terminal.replay": {
        return this.handleTerminalReplay({ ...args, message: args.message });
      }
    }
  }

  private async handleTerminalReplay(
    args: HandleDaemonTerminalMessageArgs & { message: TerminalReplayMessage },
  ): Promise<void> {
    const receivedAt = this.markReplayStage("daemon-received", args.message);
    const sourceMessage = args.message;
    const replayOffset = this.outputSequenceRebase.baseFor(
      sourceMessage.terminalId,
    );
    const replaySession = runEventLoopWorkSync(
      "ws:daemon terminal.replay terminal-lookup",
      () => getTerminalById(this.options.db, sourceMessage.terminalId),
    );
    const isOwned = (current: TerminalSessionRow | null): boolean => {
      if (
        !current ||
        (current.hostId === args.hostId &&
          current.daemonSessionId === args.sessionId)
      ) {
        return true;
      }
      this.options.logger.warn(
        {
          hostId: args.hostId,
          ownerHostId: current.hostId,
          terminalId: current.id,
        },
        "Ignoring terminal replay from a non-owner host",
      );
      return false;
    };
    if (!isOwned(replaySession)) return;
    const current = replaySession;
    if (current) {
      this.beginTerminalReplay(current.id);
      return this.handleTerminalReplayWork(
        args,
        replaySession,
        replayOffset,
        receivedAt,
      ).finally(() => this.finishTerminalReplay(current.id));
    }
    return this.handleTerminalReplayWork(
      args,
      replaySession,
      replayOffset,
      receivedAt,
    );
  }

  private async handleTerminalReplayWork(
    args: HandleDaemonTerminalMessageArgs & { message: TerminalReplayMessage },
    replaySession: TerminalSessionRow | null,
    replayOffset: number,
    receivedAt: number,
  ): Promise<void> {
    const earlyKey = terminalResponseRpcKey(args.sessionId, args.message);
    const pendingAttach = this.pendingAttaches.keyFor(earlyKey);
    const live: ReplayLiveOutput = { chunks: [], bytes: 0 };
    const listeners =
      replaySession && pendingAttach?.sinceSeq === 0
        ? (this.replayLiveOutput.get(replaySession.id) ??
          new Set<ReplayLiveOutput>())
        : null;
    if (listeners && replaySession) {
      listeners.add(live);
      this.replayLiveOutput.set(replaySession.id, listeners);
    }
    try {
      await this.deliverTerminalReplay(
        args,
        replaySession,
        replayOffset,
        pendingAttach,
        live,
        receivedAt,
      );
    } finally {
      if (listeners && replaySession) {
        listeners.delete(live);
        if (listeners.size === 0)
          this.replayLiveOutput.delete(replaySession.id);
      }
    }
  }

  private async deliverTerminalReplay(
    args: HandleDaemonTerminalMessageArgs & { message: TerminalReplayMessage },
    replaySession: TerminalSessionRow | null,
    replayOffset: number,
    pendingAttach: PendingTerminalAttachKey | null,
    live: ReplayLiveOutput,
    receivedAt: number,
  ): Promise<void> {
    const sourceMessage = args.message;
    const attributionAlreadyRecorded = this.forgetAttributedAttachFailure(
      terminalResponseRpcKey(args.sessionId, sourceMessage),
    );
    const current = replaySession;
    const pendingBatches = current
      ? (this.pendingRetainedOutput.get(current.id) ?? []).map((batch) => ({
          batch,
          chunks: [...batch.chunks],
          hostId: batch.hostId,
        }))
      : [];
    const persistedPendingChunks = new Map(
      pendingBatches.map(({ batch }) => [
        batch,
        new Set<TerminalOutputChunk>(),
      ]),
    );
    const stillOwned = (): boolean => {
      if (
        this.outputSequenceRebase.baseFor(sourceMessage.terminalId) !==
        replayOffset
      ) {
        return false;
      }
      if (replaySession === null) return true;
      const latest = getTerminalById(this.options.db, sourceMessage.terminalId);
      return (
        latest !== null &&
        latest.hostId === replaySession.hostId &&
        (latest.daemonSessionId === null ||
          latest.daemonSessionId === args.sessionId) &&
        latest.status === replaySession.status
      );
    };
    let replayOwnershipChanged = false;
    const checkReplayAfterYield = (): boolean => {
      if (this.terminalOutputWritesStopped) return false;
      if (!replayOwnershipChanged && !stillOwned())
        replayOwnershipChanged = true;
      return true;
    };
    const scanStartedAt = this.markReplayStage(
      "holder-scan-start",
      sourceMessage,
    );
    let sourceChunks = sourceMessage.chunks;
    const holderScanTiming = { yieldMs: 0 };
    if (replaySession !== null) {
      sourceChunks = await this.stripPendingHolderMarkerFromReplay(
        replaySession,
        sourceChunks,
        holderScanTiming,
      );
    }
    const scanEndedAt = this.markReplayStage("holder-scan-end", sourceMessage);
    if (this.terminalOutputWritesStopped) return;
    if (!stillOwned()) replayOwnershipChanged = true;
    const replayHeader = this.outputSequenceRebase.replayToServer(
      { ...sourceMessage, chunks: [] },
      replayOffset,
    );
    const rebasedChunks: TerminalReplayMessage["chunks"] = [];
    const retainedHeap: TerminalOutputChunk[] = [];
    let retainedTailBytes = 0;
    const retainedSequences = new Set<number>();
    let replayBytes = 0;
    const retainTail = (chunk: TerminalOutputChunk): void => {
      if (retainedSequences.has(chunk.seq)) return;
      const bytes = Math.min(
        Buffer.byteLength(chunk.dataBase64, "base64"),
        TERMINAL_RETAINED_OUTPUT_BYTES,
      );
      let index = retainedHeap.length;
      retainedHeap.push(chunk);
      while (index > 0) {
        const parent = (index - 1) >>> 1;
        const parentChunk = retainedHeap[parent];
        if (!parentChunk || parentChunk.seq <= chunk.seq) break;
        retainedHeap[index] = parentChunk;
        index = parent;
      }
      retainedHeap[index] = chunk;
      retainedSequences.add(chunk.seq);
      retainedTailBytes += bytes;
      while (
        retainedTailBytes > TERMINAL_RETAINED_OUTPUT_BYTES &&
        retainedHeap.length > 1
      ) {
        const removed = retainedHeap[0];
        const last = retainedHeap.pop();
        if (!removed || !last) break;
        if (retainedHeap.length > 0) {
          let parent = 0;
          while (true) {
            const left = parent * 2 + 1;
            if (left >= retainedHeap.length) break;
            const right = left + 1;
            const child =
              right < retainedHeap.length &&
              retainedHeap[right]!.seq < retainedHeap[left]!.seq
                ? right
                : left;
            if (last.seq <= retainedHeap[child]!.seq) break;
            retainedHeap[parent] = retainedHeap[child]!;
            parent = child;
          }
          retainedHeap[parent] = last;
        }
        retainedSequences.delete(removed.seq);
        retainedTailBytes -= Math.min(
          Buffer.byteLength(removed.dataBase64, "base64"),
          TERMINAL_RETAINED_OUTPUT_BYTES,
        );
      }
    };
    let preparedBytes = 0;
    let preparationStartedAt = performance.now();
    const prepareChunk = (chunk: TerminalOutputChunk): void => {
      retainTail(chunk);
      preparedBytes += Buffer.byteLength(chunk.dataBase64, "base64");
    };
    const capturePendingChunks = (): void => {
      if (!current) return;
      for (const batch of this.pendingRetainedOutput.get(current.id) ?? []) {
        if (batch.hostId !== current.hostId) continue;
        let captured = persistedPendingChunks.get(batch);
        if (!captured) {
          captured = new Set<TerminalOutputChunk>();
          persistedPendingChunks.set(batch, captured);
        }
        for (const chunk of batch.chunks) {
          if (captured.has(chunk)) continue;
          captured.add(chunk);
          prepareChunk(chunk);
        }
      }
    };
    for (const batch of pendingBatches) {
      if (current && batch.hostId === current.hostId) {
        for (const chunk of batch.chunks) {
          prepareChunk(chunk);
          persistedPendingChunks.get(batch.batch)?.add(chunk);
          if (
            preparedBytes >= TERMINAL_REPLAY_PREPARE_BYTES_PER_TICK ||
            performance.now() - preparationStartedAt >=
              TERMINAL_REPLAY_ACTIVE_MS_PER_TICK
          ) {
            await yieldToEventLoop();
            preparationStartedAt = performance.now();
            if (!checkReplayAfterYield()) return;
            capturePendingChunks();
            preparedBytes = 0;
          }
        }
      }
    }
    for (const chunk of sourceChunks) {
      const chunkBytes = Buffer.byteLength(chunk.dataBase64, "base64");
      replayBytes += chunkBytes;
      const rebased = { ...chunk, seq: chunk.seq + replayOffset };
      rebasedChunks.push(rebased);
      if (current) {
        prepareChunk(toTerminalOutputChunk(rebased));
      } else {
        preparedBytes += chunkBytes;
      }
      if (
        preparedBytes >= TERMINAL_REPLAY_PREPARE_BYTES_PER_TICK ||
        performance.now() - preparationStartedAt >=
          TERMINAL_REPLAY_ACTIVE_MS_PER_TICK
      ) {
        await yieldToEventLoop();
        preparationStartedAt = performance.now();
        if (!checkReplayAfterYield()) return;
        capturePendingChunks();
        preparedBytes = 0;
      }
    }

    if (this.terminalOutputWritesStopped) return;
    capturePendingChunks();
    const retainedTail = retainedHeap.sort(
      (left, right) => left.seq - right.seq,
    );
    const latest = current
      ? getTerminalById(this.options.db, current.id)
      : null;
    const replacement =
      current !== null &&
      (latest === null ||
        latest.hostId !== current.hostId ||
        (latest.daemonSessionId !== null &&
          latest.daemonSessionId !== args.sessionId) ||
        this.outputSequenceRebase.baseFor(sourceMessage.terminalId) !==
          replayOffset);
    const rpcKey = terminalResponseRpcKey(args.sessionId, sourceMessage);
    if (replacement) {
      const error = new ApiError(
        409,
        "terminal_replaced",
        "Terminal session was replaced while replaying output",
      );
      this.pendingAttaches.fail(rpcKey, error);
      this.pendingOutputReads.fail(rpcKey, error);
      this.pendingCatchUps.fail(rpcKey, error);
      this.options.logger.info(
        {
          daemonSessionId: args.sessionId,
          hostId: args.hostId,
          processId: process.pid,
          requestId: sourceMessage.requestId,
          terminalId: sourceMessage.terminalId,
        },
        "Terminal replay discarded after ownership change",
      );
      return;
    }
    const persistenceStartedAt = this.markReplayStage(
      "persistence-start",
      sourceMessage,
    );
    const retainedAppendPerformed = current !== null && retainedTail.length > 0;
    if (retainedAppendPerformed && current) {
      runEventLoopWorkSync("ws:daemon terminal.replay append-retained", () => {
        const timings = appendRetainedTerminalOutputChunks(this.options.db, {
          hostId: current.hostId,
          terminalSessionId: current.id,
          chunks: retainedTail,
          clock: Date.now,
          measureClock: this.options.retainedOutputMeasureClock,
        });
        this.logSlowRetainedOutputAppend(current.id, current.hostId, timings);
      });
      const remaining = this.pendingRetainedOutput
        .get(current.id)
        ?.flatMap((batch) => {
          const persisted = persistedPendingChunks.get(batch);
          if (!persisted) return [batch];
          batch.chunks = batch.chunks.filter((chunk) => !persisted.has(chunk));
          return batch.chunks.length > 0 ? [batch] : [];
        });
      if (remaining?.length)
        this.pendingRetainedOutput.set(current.id, remaining);
      else this.pendingRetainedOutput.delete(current.id);
    }

    const persistenceEndedAt = this.markReplayStage(
      "persistence-end",
      sourceMessage,
    );
    if (current && (current.status === "exited" || replayOwnershipChanged)) {
      if (latest?.status === "exited") {
        markRetainedTerminalOutputExited(
          this.options.db,
          latest.id,
          latest.hostId,
          Date.now(),
        );
      }
    }
    let attachMessage = { ...replayHeader, chunks: rebasedChunks };
    if (
      pendingAttach?.sinceSeq === 0 &&
      current !== null &&
      !this.rawReplaySockets.has(pendingAttach.socket)
    ) {
      const replay = this.boundedReplay.forAttach({
        ...attachMessage,
        terminalId: current.id,
        daemonSessionId: args.sessionId,
        cols: current.cols,
        rows: current.rows,
      });
      if (!checkReplayAfterYield()) return;
      const latestGrid = getTerminalById(this.options.db, current.id);
      if (
        latestGrid === null ||
        latestGrid.hostId !== current.hostId ||
        (latestGrid.daemonSessionId !== null &&
          latestGrid.daemonSessionId !== args.sessionId) ||
        this.outputSequenceRebase.baseFor(sourceMessage.terminalId) !==
          replayOffset
      ) {
        const error = new ApiError(
          409,
          "terminal_replaced",
          "Terminal session was replaced while replaying output",
        );
        this.pendingAttaches.fail(rpcKey, error);
        this.pendingOutputReads.fail(rpcKey, error);
        this.pendingCatchUps.fail(rpcKey, error);
        return;
      }
      if (
        live.bytes <= TERMINAL_SCROLLBACK_MAX_BYTES &&
        !replayOwnershipChanged &&
        latestGrid?.cols === current.cols &&
        latestGrid.rows === current.rows
      )
        attachMessage = { ...replayHeader, ...replay };
      const suffix = (
        live.bytes > TERMINAL_SCROLLBACK_MAX_BYTES ? [] : live.chunks
      ).filter((chunk) => chunk.seq >= attachMessage.nextSeq);
      if (suffix.length > 0)
        attachMessage = {
          ...attachMessage,
          chunks: [...attachMessage.chunks, ...suffix],
          nextSeq: suffix.at(-1)!.seq + 1,
        };
    }
    const message = { ...replayHeader, chunks: rebasedChunks };
    const path = pendingAttach
      ? this.directOutputSockets.has(pendingAttach.socket)
        ? "data-plane"
        : "websocket"
      : this.pendingOutputReads.keyFor(rpcKey)
        ? "output-read"
        : this.pendingCatchUps.keyFor(rpcKey)
          ? "catch-up"
          : "unmatched";
    const dispatchStartedAt = this.markReplayStage(
      "dispatch-start",
      sourceMessage,
    );
    const callers = [
      this.pendingAttaches.settle(rpcKey, attachMessage)
        ? "terminal-attach"
        : null,
      this.pendingOutputReads.settle(rpcKey, message) ? "output-read" : null,
      this.pendingCatchUps.settle(rpcKey, message) ? "catch-up" : null,
    ].filter((caller): caller is string => caller !== null);
    const dispatchEndedAt = this.markReplayStage("dispatch-end", sourceMessage);
    if (
      attributionAlreadyRecorded ||
      this.forgetAttributedAttachFailure(rpcKey)
    )
      return;
    this.logReplayAttribution({
      timings: {
        daemonMs:
          pendingAttach === null
            ? null
            : receivedAt - pendingAttach.requestedAt,
        holderScanMs: scanEndedAt - scanStartedAt,
        holderScanActiveMs: Math.max(
          0,
          scanEndedAt - scanStartedAt - holderScanTiming.yieldMs,
        ),
        holderScanYieldMs: holderScanTiming.yieldMs,
        persistenceMs: persistenceEndedAt - persistenceStartedAt,
        dispatchMs: dispatchEndedAt - dispatchStartedAt,
        serverMs: dispatchEndedAt - receivedAt,
      },
      path,
      callers: callers.length > 0 ? callers : ["unmatched"],
      daemonSessionId: args.sessionId,
      hostId: args.hostId,
      processId: process.pid,
      replayBytes,
      replayChunks: sourceChunks.length,
      retainedWriteBytes: retainedAppendPerformed ? retainedTailBytes : 0,
      retainedWriteChunks: retainedAppendPerformed ? retainedTail.length : 0,
      maxRetainedWriteBatchBytes: retainedAppendPerformed
        ? retainedTailBytes
        : 0,
      maxRetainedWriteBatchChunks: retainedAppendPerformed
        ? retainedTail.length
        : 0,
      requestId: sourceMessage.requestId,
      terminalId: sourceMessage.terminalId,
    });
  }

  private finalizeTerminalExit(args: HandleDaemonTerminalMessageArgs): void {
    if (this.terminalOutputWritesStopped) return;
    if (args.message.type !== "terminal.exited") {
      return;
    }
    let closeReason = args.message.closeReason;
    if (closeReason === "native-idle-reaped") {
      const current = getTerminalById(this.options.db, args.message.terminalId);
      const native =
        current?.threadId == null
          ? null
          : getNativeTerminalThread(this.options.db, current.threadId);
      if (
        current === null ||
        native === null ||
        native.terminalSessionId !== current.id ||
        current.nativeIdleReapToken === null ||
        current.nativeIdleReapUntil !== null
      ) {
        closeReason = "process-exit";
      }
    }
    const exited = updateTerminalSession(this.options.db, {
      scope: {
        daemonSessionId: args.sessionId,
        kind: "daemon",
        terminalId: args.message.terminalId,
      },
      update: {
        closeReason,
        exitCode: args.message.exitCode,
        kind: "exit",
        retainDaemonSession: this.directOutputSessionIds.has(args.sessionId),
      },
    });
    if (!exited) {
      return;
    }
    this.nativeIdleReaps.get(exited.id)?.settle();
    this.clearDeviceHandoffAttention(exited.id);
    this.forgetForwardedNextSeq(exited.id);
    this.outputFlow.forgetTerminal(exited.id);
    this.flushRetainedOutput(exited.id);
    markRetainedTerminalOutputExited(
      this.options.db,
      exited.id,
      exited.hostId,
      Date.now(),
    );
    this.pendingCloses.settle(
      terminalRpcKey(args.sessionId, exited.id, exited.id),
      exited,
    );
    this.notifyTerminalSessionChanged(exited);
    const session = this.toTerminalSession(exited);
    this.options.hub.sendTerminalClientMessage(exited.id, {
      type: "exited",
      session,
    });
    this.rejectPendingAttachesForTerminal({
      terminalId: exited.id,
      code: "terminal_exited",
      message: "Terminal session exited",
    });
    this.rejectPendingOutputReadsForTerminal({
      terminalId: exited.id,
      code: "terminal_exited",
      message: "Terminal session exited",
    });
  }

  handleDaemonSessionClosed(args: HandleDaemonSessionClosedArgs): void {
    this.disconnectDaemonSessionTerminals({ daemonSessionId: args.sessionId });
  }

  private closeThreadTerminalsForLifecycle(
    args: CloseThreadTerminalsForLifecycleArgs,
  ): void {
    const currentSessions = listTerminalSessions(this.options.db, {
      scope: { kind: "thread", threadId: args.threadId },
      visible: false,
    });
    this.requestTerminalCloses({
      closeReason: args.closeReason,
      sessions: currentSessions,
    });
    const exitedSessions = updateTerminalSessions(this.options.db, {
      scope: {
        kind: "thread",
        statuses: NON_TERMINAL_SESSION_STATUSES,
        threadId: args.threadId,
      },
      update: { closeReason: args.closeReason, kind: "exit" },
    });
    this.publishLifecycleTerminalExitsForSessions({
      currentSessions,
      exitedSessions,
      message: args.message,
    });
  }

  private publishLifecycleTerminalExitsForSessions(
    args: PublishLifecycleTerminalExitsForSessionsArgs,
  ): void {
    this.publishLifecycleTerminalExits({
      code: "terminal_closed",
      message: args.message,
      previousSessionsById: new Map(
        args.currentSessions.map((session) => [session.id, session]),
      ),
      sessions: args.exitedSessions,
    });
  }

  private requestTerminalCloses(args: RequestTerminalClosesArgs): void {
    for (const session of args.sessions) {
      const target = getTerminalDaemonCloseTarget(session);
      if (!target) {
        if (session.status === "disconnected") {
          this.queueDaemonCloseForReconnect(session);
        }
        continue;
      }
      const sent = this.options.hub.sendDaemonSessionMessage(
        target.daemonSessionId,
        {
          type: "terminal.close",
          terminalId: target.terminalId,
          reason: args.closeReason,
        },
      );
      if (!sent) {
        this.queueDaemonCloseForReconnect(session);
      }
    }
  }

  private closeStaleOpenedTerminal(args: CloseStaleOpenedTerminalArgs): void {
    const current = getTerminalById(this.options.db, args.terminalId);
    this.options.hub.sendDaemonSessionMessage(args.daemonSessionId, {
      type: "terminal.close",
      terminalId: args.terminalId,
      reason:
        current?.closeReason === undefined ||
        current.closeReason === null ||
        current.closeReason === "host-removed"
          ? "daemon-disconnect"
          : current.closeReason,
    });
  }

  private publishLifecycleTerminalExits(
    args: PublishLifecycleTerminalExitsArgs,
  ): void {
    for (const session of args.sessions) {
      const previousSession = args.previousSessionsById.get(session.id);
      if (previousSession?.daemonSessionId) {
        this.rejectPendingOpenForTerminal({
          daemonSessionId: previousSession.daemonSessionId,
          terminalId: session.id,
          status: 409,
          code: args.code,
          message: args.message,
        });
      }
      this.notifyExitedTerminalSession({
        session,
        code: args.code,
        message: args.message,
      });
    }
  }

  private notifyExitedTerminalSession(
    args: NotifyExitedTerminalSessionArgs,
  ): void {
    if (this.terminalOutputWritesStopped) return;
    this.nativeIdleReaps.get(args.session.id)?.settle();
    this.clearDeviceHandoffAttention(args.session.id);
    this.flushRetainedOutput(args.session.id);
    markRetainedTerminalOutputExited(
      this.options.db,
      args.session.id,
      args.session.hostId,
      Date.now(),
    );
    this.forgetForwardedNextSeq(args.session.id);
    this.outputFlow.forgetTerminal(args.session.id);
    this.notifyTerminalSessionChanged(args.session);
    this.options.hub.sendTerminalClientMessage(args.session.id, {
      type: "exited",
      session: this.toTerminalSession(args.session),
    });
    this.rejectPendingAttachesForTerminal({
      terminalId: args.session.id,
      code: args.code,
      message: args.message,
    });
    this.rejectPendingOutputReadsForTerminal({
      terminalId: args.session.id,
      code: args.code,
      message: args.message,
    });
  }

  private forwardBrowserTerminalInput(
    args: HandleBrowserTerminalMessageArgs,
  ): void {
    if (args.message.type !== "input") {
      return;
    }
    const current = this.getRunningBrowserTerminal(args);
    if (!current) {
      return;
    }
    this.options.hub.recordTerminalClientSeen(
      current.id,
      args.socket,
      Date.now(),
    );
    this.applySharedTerminalSize(args);
    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      {
        type: "terminal.input",
        terminalId: current.id,
        dataBase64: args.message.dataBase64,
      },
    );
    if (!sent) {
      this.sendTerminalSocketError({
        socket: args.socket,
        code: "host_disconnected",
        message: "Host is not connected",
      });
      this.disconnectDaemonSessionTerminals({
        daemonSessionId: current.daemonSessionId,
      });
    } else if (
      args.message.isUserInput !== false &&
      args.message.dataBase64.length > 0
    ) {
      this.recordDirectTerminalInput(current.id);
    }
  }

  private resizeBrowserTerminal(args: HandleBrowserTerminalMessageArgs): void {
    if (args.message.type !== "resize") {
      return;
    }
    this.options.hub.recordTerminalClientSize(
      args.terminalId,
      args.socket,
      { cols: args.message.cols, rows: args.message.rows },
      Date.now(),
      args.message.claim === true,
    );
    this.applySharedTerminalSize({ ...args, resizeSeq: args.message.seq });
    if (
      args.message.seq !== undefined &&
      this.resizeAckSockets.has(args.socket)
    ) {
      this.options.hub.sendTerminalSocketMessage(args.socket, {
        type: "resize-applied",
        seq: args.message.seq,
      });
    }
  }

  private applySharedTerminalSize(args: {
    socket: TerminalClientSocket | null;
    terminalId: string;
    resizeSeq?: number;
  }): void {
    const size = this.options.hub.terminalSharedSize(
      args.terminalId,
      Date.now(),
    );
    if (size === null) {
      return;
    }
    const current = getTerminalById(this.options.db, args.terminalId);
    if (!current || !isRunningBrowserTerminalSession(current)) {
      return;
    }
    if (current.cols === size.cols && current.rows === size.rows) {
      return;
    }
    this.resizeRunningBrowserTerminal(args, current, size);
  }

  private resizeRunningBrowserTerminal(
    args: { resizeSeq?: number; socket: TerminalClientSocket | null },
    current: RunningBrowserTerminalSession,
    size: { cols: number; rows: number },
  ): void {
    if (current.cols !== size.cols || current.rows !== size.rows) {
      const resized = updateTerminalById(this.options.db, current.id, {
        cols: size.cols,
        kind: "size",
        rows: size.rows,
      });
      if (resized) {
        this.resizeTerminalScreenState(resized);
        const session = this.toTerminalSession(resized);
        this.notifyTerminalSessionChanged(resized);
        const message = {
          type: "session-updated",
          session,
        } satisfies TerminalServerMessage;
        const resizeSeq = args.resizeSeq;
        const tagResizeEcho =
          args.socket !== null &&
          resizeSeq !== undefined &&
          this.resizeSeqEchoSockets.has(args.socket);
        if (tagResizeEcho && args.socket !== null && resizeSeq !== undefined) {
          this.options.hub.sendTerminalClientMessage(
            resized.id,
            message,
            args.socket,
          );
          this.options.hub.sendTerminalSocketMessage(args.socket, {
            ...message,
            resizeSeq,
          });
        } else {
          this.options.hub.sendTerminalClientMessage(resized.id, message);
        }
      }
    }
    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      {
        type: "terminal.resize",
        terminalId: current.id,
        cols: size.cols,
        rows: size.rows,
      },
    );
    if (!sent) {
      if (args.socket !== null) {
        this.sendTerminalSocketError({
          socket: args.socket,
          code: "host_disconnected",
          message: "Host is not connected",
        });
      }
      this.disconnectDaemonSessionTerminals({
        daemonSessionId: current.daemonSessionId,
      });
    }
  }

  private getRunningBrowserTerminal(
    args: GetRunningBrowserTerminalArgs,
  ): RunningBrowserTerminalSession | null {
    const current = this.getBrowserTerminalSession(args);
    if (!current) {
      return null;
    }
    if (
      !isRunningBrowserTerminalSession(current) ||
      this.nativeIdleReapInFlight(args.terminalId, current)
    ) {
      if (current.status !== "disconnected") {
        this.sendTerminalSocketError({
          socket: args.socket,
          code: "terminal_not_running",
          message: "Terminal session is not running",
        });
      }
      return null;
    }
    return current;
  }

  private getBrowserTerminalSession(
    args: GetBrowserTerminalSessionArgs,
  ): TerminalSessionRow | null {
    const current = getTerminalById(this.options.db, args.terminalId);
    if (!current) {
      if (args.reportMissing !== false) {
        this.sendTerminalSocketError({
          socket: args.socket,
          code: "terminal_not_found",
          message: "Terminal session not found",
        });
      }
      return null;
    }
    return current;
  }

  private disconnectDaemonSessionTerminals(
    args: DisconnectDaemonSessionTerminalsArgs,
  ): void {
    const disconnected = [
      ...updateTerminalSessions(this.options.db, {
        scope: {
          daemonSessionId: args.daemonSessionId,
          kind: "daemon",
          statuses: ["running"],
        },
        update: { kind: "disconnect", retainDaemonSession: true },
      }),
      ...updateTerminalSessions(this.options.db, {
        scope: {
          daemonSessionId: args.daemonSessionId,
          kind: "daemon",
          statuses: ["starting"],
        },
        update: { kind: "disconnect", retainDaemonSession: false },
      }),
    ];
    this.pendingCatchUps.failAllMatching(
      (pending) => pending.daemonSessionId === args.daemonSessionId,
      new ApiError(502, "host_disconnected", "Host is not connected"),
    );
    for (const session of disconnected) {
      this.rejectPendingClose(
        session.id,
        new ApiError(
          502,
          "host_disconnected",
          "Host disconnected while closing terminal session",
        ),
      );
      this.rejectPendingOpenForTerminal({
        daemonSessionId: args.daemonSessionId,
        terminalId: session.id,
        status: 502,
        code: "host_disconnected",
        message: "Host disconnected while opening terminal session",
      });
      this.rejectPendingAttachesForTerminal({
        terminalId: session.id,
        code: "host_disconnected",
        message: "Host disconnected from terminal session",
      });
      this.rejectPendingOutputReadsForTerminal({
        terminalId: session.id,
        code: "host_disconnected",
        message: "Host disconnected from terminal session",
      });
      this.options.logger.info(
        { terminalId: session.id, sessionId: args.daemonSessionId },
        "Terminal session disconnected with daemon session",
      );
      this.notifyTerminalSessionChanged(session);
      this.options.hub.sendTerminalClientMessage(session.id, {
        type: "session-updated",
        session: this.toTerminalSession(session),
      });
    }
  }

  private finalizeTimedOutTerminalClose(
    pending: PendingTerminalCloseKey,
    error: Error,
  ): void {
    if (this.terminalOutputWritesStopped) return;
    if (
      !(error instanceof ApiError) ||
      error.body.code !== "terminal_close_timeout"
    ) {
      return;
    }
    const exited = updateTerminalSession(this.options.db, {
      scope: {
        daemonSessionId: pending.daemonSessionId,
        kind: "daemon",
        statuses: DAEMON_OWNED_TERMINAL_STATUSES,
        terminalId: pending.terminalId,
      },
      update: {
        closeReason: pending.closeReason,
        exitCode: null,
        kind: "exit",
      },
    });
    if (!exited) {
      return;
    }

    this.options.logger.warn(
      {
        err: error,
        sessionId: pending.daemonSessionId,
        terminalId: pending.terminalId,
      },
      "Finalized terminal after close acknowledgement timed out",
    );
    this.notifyExitedTerminalSession({
      code: error.body.code,
      message: error.body.message,
      session: exited,
    });
  }

  private rejectPendingClose(terminalId: string, error: Error): void {
    this.pendingCloses.failAllMatching(
      (pending) => pending.terminalId === terminalId,
      error,
    );
  }

  private requestTerminalCatchUp(args: {
    daemonSessionId: string;
    terminalId: string;
  }): void {
    const sinceSeq = this.forwardedNextSeqByTerminalId.get(args.terminalId);
    if (
      sinceSeq === undefined ||
      !this.options.hub.hasTerminalClients(args.terminalId)
    ) {
      return;
    }
    if (!this.directOutputSessionIds.has(args.daemonSessionId)) {
      this.outputFlow.bindDaemonSession(args.terminalId, args.daemonSessionId);
    }
    const requestId = randomUUID();
    const pending: PendingTerminalRpcKey = {
      daemonSessionId: args.daemonSessionId,
      requestId,
      rpcKey: terminalRpcKey(args.daemonSessionId, args.terminalId, requestId),
      terminalId: args.terminalId,
    };
    this.catchingUpTerminalIds.add(args.terminalId);
    this.terminalScreenStates.remove(args.terminalId);
    void this.pendingCatchUps.claim(pending).promise.catch(() => undefined);
    const sent = this.options.hub.sendDaemonSessionMessage(
      args.daemonSessionId,
      {
        type: "terminal.attach",
        requestId,
        terminalId: args.terminalId,
        sinceSeq: this.outputSequenceRebase.toDaemon(args.terminalId, sinceSeq),
        tailBytes: TERMINAL_SCROLLBACK_MAX_BYTES,
      },
    );
    if (!sent) {
      this.pendingCatchUps.fail(
        pending.rpcKey,
        new ApiError(502, "host_disconnected", "Host is not connected"),
      );
    }
  }

  private completeTerminalCatchUp(
    pending: PendingTerminalRpcKey,
    message: TerminalReplayMessage,
  ): void {
    this.catchingUpTerminalIds.delete(pending.terminalId);
    const threadId =
      getTerminalById(this.options.db, pending.terminalId)?.threadId ?? null;
    for (const chunk of message.chunks) {
      this.forwardTerminalOutput(pending.terminalId, chunk, threadId);
    }
  }

  private bufferPendingHolderOutput(
    sessionId: string,
    message: TerminalOutputMessage,
    current: TerminalSessionRow,
  ): boolean {
    if (this.terminalOutputWritesStopped) return true;
    if (!this.pendingHolderMarkers.has(current.id)) return false;
    const chunk = message.chunk;
    const data = Buffer.from(chunk.dataBase64, "base64");
    let pending = this.pendingHolderOutput.get(current.id);
    if (pending === undefined) {
      const releasedPrefix =
        this.releasedHolderMarkerPrefixes.get(current.id) ?? null;
      const inspection = inspectTerminalHolderMarker(
        Buffer.concat([releasedPrefix ?? Buffer.alloc(0), data]),
      );
      if (inspection.kind === "mismatch") {
        this.pendingHolderMarkers.delete(current.id);
        this.releasedHolderMarkerPrefixes.delete(current.id);
        return false;
      }
      const timer = setTimeout(() => {
        const timedOut = this.pendingHolderOutput.get(current.id);
        const stripState: HolderMarkerStripState = {
          chunks: [],
          data: timedOut?.chunks.map((part) => part.data) ?? [],
          releasedPrefix: timedOut?.releasedPrefix ?? null,
        };
        if (
          timedOut !== undefined &&
          !shouldFlushHolderMarkerChunksOnTimeout(stripState)
        )
          return;
        this.flushPendingHolderOutput(
          current.id,
          timeoutReleasedHolderMarkerPrefix(stripState),
        );
      }, TERMINAL_HOLDER_MARKER_TIMEOUT_MS);
      timer.unref?.();
      pending = { chunks: [], timer, releasedPrefix };
      this.pendingHolderOutput.set(current.id, pending);
    }
    pending.chunks.push({
      current,
      sessionId,
      chunk,
      data,
    });
    const combined = Buffer.concat([
      pending.releasedPrefix ?? Buffer.alloc(0),
      ...pending.chunks.map((part) => part.data),
    ]);
    const inspection = inspectTerminalHolderMarker(combined);
    if (inspection.kind === "pending") return true;
    if (inspection.kind === "mismatch") {
      this.flushPendingHolderOutput(current.id);
      return true;
    }

    clearTimeout(pending.timer);
    this.pendingHolderOutput.delete(current.id);
    this.pendingHolderMarkers.delete(current.id);
    this.releasedHolderMarkerPrefixes.delete(current.id);
    if (inspection.terminalId === current.id) {
      updateTerminalSession(this.options.db, {
        scope: {
          kind: "terminal",
          statuses: ["starting", "running"],
          terminalId: current.id,
        },
        update: { kind: "holder-backed" },
      });
    }
    const stripState: HolderMarkerStripState = {
      chunks: [],
      data: [],
      releasedPrefix: pending.releasedPrefix,
    };
    const outputChunks = pending.chunks.flatMap((part) =>
      stripHolderMarkerChunks(part.chunk, stripState),
    );
    for (const [index, part] of pending.chunks.entries()) {
      const outputChunk = outputChunks[index] ?? part.chunk;
      this.processTerminalOutputChunk(
        part.sessionId,
        { type: "terminal.output", terminalId: current.id, chunk: part.chunk },
        part.current,
        outputChunk,
      );
    }
    return true;
  }

  private async stripPendingHolderMarkerFromReplay(
    current: TerminalSessionRow,
    chunks: TerminalReplayMessage["chunks"],
    timing: { yieldMs: number },
  ): Promise<TerminalReplayMessage["chunks"]> {
    let activeStartedAt = performance.now();
    const yieldScan = async () => {
      const startedAt = performance.now();
      await yieldToEventLoop();
      timing.yieldMs += performance.now() - startedAt;
      activeStartedAt = performance.now();
    };
    const markerPending = this.pendingHolderMarkers.has(current.id);
    const marker = Buffer.from(
      `${TERMINAL_HOLDER_MARKER_PREFIX}${current.id}\u0007`,
    );
    let markerFound = false;
    let pendingBytes = Buffer.alloc(0);
    const outputBuffers: Buffer[] = [];
    const outputLengths: number[] = [];
    const capacities: number[] = [];
    let targetIndex = 0;
    let targetOffset = 0;
    const emit = (bytes: Buffer): void => {
      let sourceOffset = 0;
      while (sourceOffset < bytes.length) {
        while (
          targetIndex < outputBuffers.length &&
          targetOffset >= capacities[targetIndex]!
        ) {
          targetIndex += 1;
          targetOffset = 0;
        }
        const target = outputBuffers[targetIndex];
        if (!target) return;
        const length = Math.min(
          bytes.length - sourceOffset,
          target.length - targetOffset,
        );
        bytes.copy(target, targetOffset, sourceOffset, sourceOffset + length);
        sourceOffset += length;
        targetOffset += length;
        outputLengths[targetIndex] = targetOffset;
      }
    };
    let bytesRead = 0;
    for (const chunk of chunks) {
      runEventLoopWorkSync(
        "ws:daemon terminal.replay holder-marker-scan",
        () => {
          const data = Buffer.from(chunk.dataBase64, "base64");
          outputBuffers.push(Buffer.alloc(data.length));
          outputLengths.push(0);
          capacities.push(data.length);
          const scan = Buffer.concat([pendingBytes, data]);
          let offset = 0;
          for (;;) {
            const markerOffset = scan.indexOf(marker, offset);
            if (markerOffset < 0) {
              const safeEnd = Math.max(offset, scan.length - marker.length + 1);
              emit(scan.subarray(offset, safeEnd));
              pendingBytes = scan.subarray(safeEnd);
              break;
            }
            markerFound = true;
            emit(scan.subarray(offset, markerOffset));
            offset = markerOffset + marker.length;
          }
          bytesRead += data.length;
        },
      );
      if (
        bytesRead >= TERMINAL_REPLAY_PREPARE_BYTES_PER_TICK ||
        performance.now() - activeStartedAt >=
          TERMINAL_REPLAY_ACTIVE_MS_PER_TICK
      ) {
        bytesRead = 0;
        await yieldScan();
      }
    }
    if (this.terminalOutputWritesStopped) return chunks;
    if (!markerFound && !current.holderBacked) {
      runEventLoopWorkSync(
        "ws:daemon terminal.replay holder-output-flush",
        () => this.flushPendingHolderOutput(current.id),
      );
      return chunks;
    }
    if (!markerFound) return chunks;
    emit(pendingBytes);
    runEventLoopWorkSync(
      "ws:daemon terminal.replay holder-marker-state",
      () => {
        if (markerPending) {
          this.pendingHolderMarkers.delete(current.id);
          this.releasedHolderMarkerPrefixes.delete(current.id);
          updateTerminalSession(this.options.db, {
            scope: {
              kind: "terminal",
              statuses: ["starting", "running"],
              terminalId: current.id,
            },
            update: { kind: "holder-backed" },
          });
        }
        const pending = this.pendingHolderOutput.get(current.id);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          this.pendingHolderOutput.delete(current.id);
        }
      },
    );
    const outputChunks: TerminalReplayMessage["chunks"] = [];
    let outputBytes = 0;
    activeStartedAt = performance.now();
    for (const [index, chunk] of chunks.entries()) {
      runEventLoopWorkSync(
        "ws:daemon terminal.replay holder-marker-output",
        () => {
          const outputChunk = outputBuffers[index]!.subarray(
            0,
            outputLengths[index] ?? 0,
          );
          outputChunks.push({
            ...chunk,
            dataBase64: outputChunk.toString("base64"),
          });
          outputBytes += outputChunk.length;
        },
      );
      if (
        outputBytes >= TERMINAL_REPLAY_PREPARE_BYTES_PER_TICK ||
        performance.now() - activeStartedAt >=
          TERMINAL_REPLAY_ACTIVE_MS_PER_TICK
      ) {
        outputBytes = 0;
        await yieldScan();
      }
    }
    return outputChunks;
  }

  private flushPendingHolderOutput(
    terminalId: string,
    releasedPrefix: Buffer | null = null,
  ): void {
    if (this.terminalOutputWritesStopped) return;
    const pending = this.pendingHolderOutput.get(terminalId);
    if (pending === undefined) {
      if (releasedPrefix === null) this.pendingHolderMarkers.delete(terminalId);
      else {
        this.pendingHolderMarkers.add(terminalId);
        this.releasedHolderMarkerPrefixes.set(terminalId, releasedPrefix);
      }
      return;
    }
    clearTimeout(pending.timer);
    this.pendingHolderOutput.delete(terminalId);
    if (releasedPrefix === null) {
      this.pendingHolderMarkers.delete(terminalId);
      this.releasedHolderMarkerPrefixes.delete(terminalId);
    } else {
      this.pendingHolderMarkers.add(terminalId);
      this.releasedHolderMarkerPrefixes.set(terminalId, releasedPrefix);
    }
    for (const part of pending.chunks) {
      this.processTerminalOutputChunk(
        part.sessionId,
        { type: "terminal.output", terminalId, chunk: part.chunk },
        part.current,
        part.chunk,
      );
    }
  }

  private processTerminalOutputChunk(
    sessionId: string,
    message: TerminalOutputMessage,
    current: TerminalSessionRow,
    chunk: TerminalOutputChunk,
  ): void {
    const serverSeq = this.outputSequenceRebase.toServer(
      message.terminalId,
      chunk.seq,
    );
    const outputChunk =
      serverSeq === chunk.seq ? chunk : { ...chunk, seq: serverSeq };
    this.outputFlow.recordOutput(
      message.terminalId,
      sessionId,
      outputChunk.seq,
    );
    if (
      current.status !== "running" ||
      this.catchingUpTerminalIds.has(current.id)
    ) {
      return;
    }
    this.retainTerminalOutput(current, toTerminalOutputChunk(outputChunk));
    this.forwardTerminalOutput(current.id, outputChunk, current.threadId);
  }

  private forwardTerminalOutput(
    terminalId: string,
    chunk: TerminalOutputMessage["chunk"],
    threadId: string | null,
  ): void {
    const nextSeq = this.forwardedNextSeqByTerminalId.get(terminalId) ?? 0;
    if (chunk.seq < nextSeq) {
      return;
    }
    this.setForwardedNextSeq(terminalId, chunk.seq + 1, threadId);
    for (const live of this.replayLiveOutput.get(terminalId) ?? []) {
      live.bytes += Buffer.byteLength(chunk.dataBase64, "base64");
      if (live.bytes <= TERMINAL_SCROLLBACK_MAX_BYTES)
        live.chunks.push(toTerminalOutputChunk(chunk));
    }
    this.options.hub.sendTerminalClientMessage(terminalId, {
      type: "output",
      chunk: toTerminalOutputChunk(chunk),
    });
  }

  private completePendingAttach(
    pending: PendingTerminalAttachKey,
    message: TerminalReplayMessage,
  ): void {
    const current = getTerminalById(this.options.db, pending.terminalId);
    if (!current) {
      this.outputFlow.removeClient(pending.terminalId, pending.socket);
      this.options.hub.unregisterTerminalClient(
        pending.terminalId,
        pending.socket,
      );
      this.sendTerminalSocketError({
        socket: pending.socket,
        code: "terminal_not_found",
        message: "Terminal session not found",
      });
      return;
    }

    if (
      this.directOutputSessionIds.has(pending.daemonSessionId) !==
      this.directOutputSockets.has(pending.socket)
    ) {
      this.outputFlow.removeClient(pending.terminalId, pending.socket);
      pending.socket.close(1013, "terminal-output-path-changed");
      return;
    }
    this.options.hub.registerTerminalClient(current.id, pending.socket);
    this.options.hub.linkDeviceHandoffTerminalAttachment(
      pending.handoffOwnerToken,
      current.id,
      pending.socket,
    );
    if (!this.directOutputSockets.has(pending.socket)) {
      this.outputFlow.subscribe(
        current.id,
        pending.socket,
        pending.daemonSessionId,
      );
    }
    this.setOutputFlowClientState(current.id, pending.socket, message.nextSeq);
    this.setForwardedNextSeq(
      current.id,
      Math.max(
        this.forwardedNextSeqByTerminalId.get(current.id) ?? 0,
        message.nextSeq,
      ),
      current.threadId,
    );
    this.options.hub.sendTerminalSocketMessage(pending.socket, {
      type: "attached",
      session: this.toTerminalSession(current),
      replayStartSeq: message.replayStartSeq,
      nextSeq: message.nextSeq,
    });
    this.options.hub.sendTerminalReplay(
      pending.socket,
      message.chunks.map(toTerminalOutputChunk),
    );
    const observers = this.frameObservers.get(current.id);
    if (observers?.get(pending.socket) === pending.frameObserver) {
      const early = pending.frameObserver.pending?.find(
        (frame) => frame.seq >= message.nextSeq,
      );
      if (early) {
        this.removeFrameObserver(current.id, pending.socket);
        this.sendAttachFrame(pending.socket, early);
      } else {
        observers.set(pending.socket, { nextSeq: message.nextSeq });
      }
    }
    this.repaintReopenedNativeTerminal(current);
  }

  requestNativeTerminalRepaintOnNextAttach(terminalId: string): void {
    this.nativeTerminalRepaintsOnAttach.add(terminalId);
  }

  private repaintReopenedNativeTerminal(current: TerminalSessionRow): void {
    if (!this.nativeTerminalRepaintsOnAttach.delete(current.id)) {
      return;
    }
    if (current.status !== "running" || current.daemonSessionId === null) {
      return;
    }
    const daemonSessionId = current.daemonSessionId;
    setTimeout(() => {
      const latest = getTerminalById(this.options.db, current.id);
      if (
        !latest ||
        latest.status !== "running" ||
        latest.daemonSessionId !== daemonSessionId
      ) {
        return;
      }
      const nudgeRows = latest.rows === 1 ? latest.rows + 1 : latest.rows - 1;
      this.options.hub.sendDaemonSessionMessage(daemonSessionId, {
        type: "terminal.resize",
        terminalId: latest.id,
        cols: latest.cols,
        rows: nudgeRows,
      });
      this.options.hub.sendDaemonSessionMessage(daemonSessionId, {
        type: "terminal.resize",
        terminalId: latest.id,
        cols: latest.cols,
        rows: latest.rows,
      });
    }, REOPEN_NATIVE_TERMINAL_REPAINT_DELAY_MS);
  }

  private setOutputFlowClientState(
    terminalId: string,
    socket: TerminalClientSocket,
    nextSeq: number,
  ): void {
    if (this.directOutputSockets.has(socket)) {
      return;
    }
    const visible = this.outputAckSocketVisibility.get(socket);
    this.outputFlow.setClientState(terminalId, socket, {
      acknowledgesOutput: visible !== undefined,
      nextSeq,
      visible: visible ?? false,
    });
  }

  private rejectPendingOpenForTerminal(
    args: RejectPendingOpenForTerminalArgs,
  ): void {
    this.pendingOpens.failAllMatching(
      (pending) =>
        pending.daemonSessionId === args.daemonSessionId &&
        pending.terminalId === args.terminalId,
      new ApiError(args.status, args.code, args.message),
    );
  }

  private rejectPendingAttachesForTerminal(
    args: RejectPendingAttachesForTerminalArgs,
  ): void {
    this.pendingAttaches.failAllMatching(
      (pending) => pending.terminalId === args.terminalId,
      new ApiError(409, args.code, args.message),
    );
  }

  private rejectPendingOutputReadsForTerminal(
    args: RejectPendingAttachesForTerminalArgs,
  ): void {
    this.pendingOutputReads.failAllMatching(
      (pending) => pending.terminalId === args.terminalId,
      new ApiError(409, args.code, args.message),
    );
  }

  private markReplayStage(
    stage:
      | "daemon-requested"
      | "daemon-received"
      | "holder-scan-start"
      | "holder-scan-end"
      | "persistence-start"
      | "persistence-end"
      | "dispatch-start"
      | "dispatch-end",
    detail: { terminalId: string; requestId?: string },
  ): number {
    const name = `terminal-replay-${stage}`;
    const mark = performance.mark(name, {
      detail: { terminalId: detail.terminalId, requestId: detail.requestId },
    });
    performance.clearMarks(name);
    return mark.startTime;
  }

  private logReplayAttribution(fields: {
    failureCode?: string;
    failureMessage?: string;
    timings?: {
      daemonMs: number | null;
      holderScanMs: number;
      holderScanActiveMs: number;
      holderScanYieldMs: number;
      persistenceMs: number;
      dispatchMs: number;
      serverMs: number;
    };
    path: string;
    callers: string[];
    daemonSessionId: string | null;
    hostId: string | null;
    processId: number;
    replayBytes: number;
    replayChunks: number;
    retainedWriteBytes: number;
    retainedWriteChunks: number;
    maxRetainedWriteBatchBytes: number;
    maxRetainedWriteBatchChunks: number;
    requestId: string | null | undefined;
    terminalId: string;
  }): void {
    this.options.logger.info(fields, "Terminal replay attributed");
  }

  private attributeEmptyAttach(
    session: {
      id: string;
      hostId: string | null;
      daemonSessionId: string | null;
    },
    socket: TerminalClientSocket,
    outcome: string,
    requestId: string | null = null,
    error?: Error,
  ): void {
    this.logReplayAttribution({
      ...(error === undefined
        ? {}
        : {
            failureCode:
              error instanceof ApiError
                ? error.body.code
                : "terminal_attach_failed",
            failureMessage:
              error instanceof ApiError ? error.body.message : error.message,
          }),
      path: `${this.directOutputSockets.has(socket) ? "data-plane" : "websocket"}/${outcome}`,
      callers: ["terminal-attach"],
      daemonSessionId: session.daemonSessionId,
      hostId: session.hostId,
      processId: process.pid,
      replayBytes: 0,
      replayChunks: 0,
      retainedWriteBytes: 0,
      retainedWriteChunks: 0,
      maxRetainedWriteBatchBytes: 0,
      maxRetainedWriteBatchChunks: 0,
      requestId,
      terminalId: session.id,
    });
  }

  private forgetAttributedAttachFailure(rpcKey: string): boolean {
    const timeout = this.attributedAttachFailures.get(rpcKey);
    if (timeout === undefined) return false;
    clearTimeout(timeout);
    return this.attributedAttachFailures.delete(rpcKey);
  }

  private clearAttributedAttachFailures(): void {
    for (const rpcKey of this.attributedAttachFailures.keys()) {
      this.forgetAttributedAttachFailure(rpcKey);
    }
  }

  private attributeFailedAttach(
    pending: PendingTerminalAttachKey,
    outcome: string,
    error?: Error,
  ): void {
    if (this.attributedAttachFailures.has(pending.rpcKey)) return;
    const session = getTerminalById(this.options.db, pending.terminalId);
    if (outcome !== "send-failed") {
      const rpcKey = pending.rpcKey;
      const timeout = setTimeout(() => {
        this.attributedAttachFailures.delete(rpcKey);
      }, this.attachReplayAttributionWindowMs);
      timeout.unref();
      this.attributedAttachFailures.set(rpcKey, timeout);
    }
    this.attributeEmptyAttach(
      {
        id: pending.terminalId,
        hostId: session?.hostId ?? null,
        daemonSessionId: pending.daemonSessionId,
      },
      pending.socket,
      outcome,
      pending.requestId,
      error,
    );
  }

  private failTerminalAttach(
    pending: PendingTerminalAttachKey,
    error: Error,
  ): void {
    this.attributeFailedAttach(
      pending,
      error === TERMINAL_ATTACH_CANCELLED ? "cancelled" : "failed",
      error,
    );
    if (error === TERMINAL_ATTACH_CANCELLED) {
      return;
    }
    this.outputFlow.removeClient(pending.terminalId, pending.socket);
    this.options.hub.unregisterTerminalClient(
      pending.terminalId,
      pending.socket,
    );
    this.applySharedTerminalSize({
      socket: null,
      terminalId: pending.terminalId,
    });
    this.sendTerminalSocketError({
      socket: pending.socket,
      code:
        error instanceof ApiError ? error.body.code : "terminal_attach_failed",
      message: error instanceof ApiError ? error.body.message : error.message,
    });
    pending.socket.close(1013, "attach-failed");
  }

  private sendTerminalSocketError(args: SendTerminalSocketErrorArgs): void {
    this.options.hub.sendTerminalSocketMessage(args.socket, {
      type: "error",
      code: args.code,
      message: args.message,
    });
  }

  onTerminalExited(listener: (session: TerminalSessionRow) => void): void {
    this.exitListeners.add(listener);
  }

  private readonly setupCueTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  private notifyTerminalSessionChanged(session: TerminalSessionRow): void {
    const previous = this.setupCueTimers.get(session.id);
    if (previous) clearTimeout(previous);
    this.setupCueTimers.delete(session.id);
    if (
      session.status === "running" &&
      session.threadId !== null &&
      session.lastUserInputAt !== null
    ) {
      const threadId = session.threadId;
      const native = getNativeTerminalThread(this.options.db, threadId);
      if (
        native?.terminalSessionId === session.id &&
        (native.nativeSessionId === null || native.awaitingSessionStart)
      ) {
        const timer = setTimeout(
          () => {
            this.setupCueTimers.delete(session.id);
            const current = getNativeTerminalThread(this.options.db, threadId);
            if (current?.terminalSessionId !== session.id) return;
            if (
              nativeTerminalMayNeedSetup({
                nativeSessionId: current.nativeSessionId,
                awaitingSessionStart: current.awaitingSessionStart,
                terminal: getTerminalById(this.options.db, session.id),
                now: Date.now(),
              })
            )
              this.options.hub.notifyThread(threadId, [
                "terminals-changed",
                "status-changed",
              ]);
          },
          Math.max(
            0,
            Math.max(session.createdAt, session.lastUserInputAt) +
              NATIVE_TERMINAL_SETUP_DELAY_MS -
              Date.now(),
          ),
        );
        timer.unref();
        this.setupCueTimers.set(session.id, timer);
      }
    }
    if (session.threadId !== null) {
      this.options.hub.notifyThread(session.threadId, [
        "terminals-changed",
        "status-changed",
      ]);
    }
    if (session.status !== "running") {
      this.cancelTerminalScreenStateRebuild(session.id);
      this.terminalScreenStates.remove(session.id);
    }
    if (session.status !== "exited") return;
    for (const listener of this.exitListeners) {
      try {
        listener(session);
      } catch (error) {
        this.options.logger.warn(
          { err: error, terminalId: session.id },
          "Terminal exit listener failed",
        );
      }
    }
  }
}
