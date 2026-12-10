import type { ProviderNativeTerminal } from "@bb/domain";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import {
  classifyHookRecord,
  classifyTranscriptRecord,
  fileSize,
  JsonlTail,
  NativeActivityTracker,
  readRecordField,
  readTailJsonlRecords,
  recordMatches,
  type JsonlRecordLocation,
  type NativeActivityReport,
  type NativeActivitySignal,
} from "./native-activity.js";
import { EvictedRecordIndex } from "./native-activity-index.js";
import {
  hookRecordSource,
  hookPublishedAtOf,
  hookSequenceOf,
  hookStartedAtSecondsOf,
  isLateHookRecord,
  hookSourceIsUnavailable,
  type HookRecordSource,
  type HookSource,
} from "./native-hook-spool.js";
import {
  findNativeSessionFile,
  type NativeHarnessEnv,
} from "./native-harness.js";

const MAX_RETAINED_RECORDS = 4096;
const MAX_RETAINED_TURNS = 128;
const MAX_RECENT_EVICTED_IDS = 4096;
export const MAX_SESSION_ADOPTIONS = 256;
const SESSION_ID_PATTERN = /^[0-9a-f-]{8,64}$/iu;
const ADOPTION_RETRY_AFTER_MS = 2_000;
const MAX_ADOPTION_ATTEMPTS_TRACKED = 64;
const MAX_HELD_FOREIGN_RECORDS = 64;
const HELD_FOREIGN_RECORD_TTL_MS = 60_000;
const CLAUDE_IDLE_INITIAL_TAIL_BYTES = 32 * 1024 * 1024;
const CLAUDE_IDLE_MAX_TAIL_BYTES = 128 * 1024 * 1024;
const CLAUDE_IDLE_READ_CHUNK_BYTES = 64 * 1024;
const CLAUDE_IDLE_LARGE_LINE_THRESHOLD_BYTES = 1024 * 1024;
const CLAUDE_IDLE_MAX_LINE_BYTES = 64 * 1024 * 1024;
const CLAUDE_IDLE_PREFIX_PROBE_BYTES = 256;
const IGNORABLE_LARGE_CLAUDE_RECORD_PREFIX =
  /^\s*\{\s*"type"\s*:\s*"(?:api-request-blob|file-history-snapshot|file-history-delta|prompt_snapshot)"/u;

function isIgnorableLargeClaudeLinePrefix(prefix: Buffer): boolean {
  return IGNORABLE_LARGE_CLAUDE_RECORD_PREFIX.test(prefix.toString("utf8"));
}

function scanClaudeTranscriptWindow(
  fd: number,
  size: number,
  startOffset: number,
  sessionId: string,
  stopStartedAt: number,
): { anchored: boolean; quiescent: boolean } {
  if (size <= 0) return { anchored: true, quiescent: false };
  const tailByte = Buffer.allocUnsafe(1);
  if (readSync(fd, tailByte, 0, 1, size - 1) !== 1 || tailByte[0] !== 0x0a) {
    return { anchored: true, quiescent: false };
  }

  const tools = new Set<string>();
  let anchored = startOffset === 0;
  let sawPriorStopCompleted = false;
  let sawCompletedTurnBoundary = false;
  let stopCompleted = false;
  let turnCompleted = false;

  const processLine = (line: string): boolean => {
    if (line.length === 0) return true;
    const record: unknown = JSON.parse(line);
    const type = readRecordField(record, "type");
    if (type === "queue-operation") {
      stopCompleted = false;
      turnCompleted = false;
      sawPriorStopCompleted = false;
    }
    if (type === "user" || type === "assistant") {
      const content = readRecordField(record, "message.content");
      if (
        !anchored &&
        (sawCompletedTurnBoundary ||
          (size - startOffset >= 64 * 1024 * 1024 &&
            type === "user" &&
            typeof content === "string"))
      ) {
        tools.clear();
        anchored = true;
      }
      if (readRecordField(record, "sessionId") !== sessionId) return false;
      stopCompleted = false;
      turnCompleted = false;
      sawPriorStopCompleted = false;
      if (!Array.isArray(content)) return true;
      for (const block of content) {
        switch (readRecordField(block, "type")) {
          case "tool_use": {
            const id = readRecordField(block, "id");
            if (typeof id !== "string") return false;
            tools.add(id);
            break;
          }
          case "tool_result": {
            const id = readRecordField(block, "tool_use_id");
            if (typeof id !== "string") return false;
            tools.delete(id);
            break;
          }
        }
      }
    }
    if (type !== "system") return true;
    const subtype = readRecordField(record, "subtype");
    const timestamp = readRecordField(record, "timestamp");
    const afterStop =
      typeof timestamp === "string" && Date.parse(timestamp) >= stopStartedAt;
    if (subtype === "stop_hook_summary") {
      const allowed = readRecordField(record, "preventedContinuation") === false;
      sawPriorStopCompleted = allowed;
      stopCompleted = afterStop && allowed;
      turnCompleted = false;
    } else if (subtype === "turn_duration") {
      if (sawPriorStopCompleted) sawCompletedTurnBoundary = true;
      turnCompleted = stopCompleted && afterStop;
    }
    return true;
  };

  const chunk = Buffer.allocUnsafe(
    Math.min(CLAUDE_IDLE_READ_CHUNK_BYTES, Math.max(1, size - startOffset)),
  );
  let position = startOffset;
  let skippingPartialFirstLine = startOffset > 0;
  let skippingLargeIgnorableLine = false;
  let lineParts: Buffer[] = [];
  let lineBytes = 0;
  let prefixBytes = Buffer.alloc(0);

  const resetLineBuffer = (): void => {
    lineParts = [];
    lineBytes = 0;
    prefixBytes = Buffer.alloc(0);
    skippingLargeIgnorableLine = false;
  };

  const appendSegment = (segment: Buffer): boolean => {
    if (segment.length === 0 || skippingLargeIgnorableLine) return true;
    if (prefixBytes.length < CLAUDE_IDLE_PREFIX_PROBE_BYTES) {
      const needed = CLAUDE_IDLE_PREFIX_PROBE_BYTES - prefixBytes.length;
      const slice = Buffer.from(
        segment.subarray(0, Math.min(needed, segment.length)),
      );
      prefixBytes =
        prefixBytes.length === 0 ? slice : Buffer.concat([prefixBytes, slice]);
    }
    const nextBytes = lineBytes + segment.length;
    if (
      nextBytes > CLAUDE_IDLE_LARGE_LINE_THRESHOLD_BYTES &&
      isIgnorableLargeClaudeLinePrefix(prefixBytes)
    ) {
      lineParts = [];
      lineBytes = 0;
      skippingLargeIgnorableLine = true;
      return true;
    }
    if (nextBytes > CLAUDE_IDLE_MAX_LINE_BYTES) return false;
    lineParts.push(Buffer.from(segment));
    lineBytes = nextBytes;
    return true;
  };

  try {
    while (position < size) {
      const toRead = Math.min(chunk.length, size - position);
      const bytesRead = readSync(fd, chunk, 0, toRead, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      let cursor = 0;

      if (skippingPartialFirstLine) {
        const firstNewline = chunk.subarray(0, bytesRead).indexOf(0x0a);
        if (firstNewline === -1) continue;
        skippingPartialFirstLine = false;
        cursor = firstNewline + 1;
      }

      while (cursor < bytesRead) {
        const windowSlice = chunk.subarray(cursor, bytesRead);
        const newlineIndex = windowSlice.indexOf(0x0a);
        if (newlineIndex === -1) {
          if (!appendSegment(windowSlice)) {
            return { anchored: true, quiescent: false };
          }
          break;
        }
        const segment = windowSlice.subarray(0, newlineIndex);
        cursor += newlineIndex + 1;
        if (skippingLargeIgnorableLine) {
          resetLineBuffer();
          continue;
        }
        if (lineBytes === 0) {
          if (
            segment.length <= CLAUDE_IDLE_LARGE_LINE_THRESHOLD_BYTES ||
            !isIgnorableLargeClaudeLinePrefix(
              segment.subarray(
                0,
                Math.min(CLAUDE_IDLE_PREFIX_PROBE_BYTES, segment.length),
              ),
            )
          ) {
            if (segment.length > CLAUDE_IDLE_MAX_LINE_BYTES) {
              return { anchored: true, quiescent: false };
            }
            if (!processLine(segment.toString("utf8"))) {
              return { anchored: true, quiescent: false };
            }
          }
          continue;
        }
        if (!appendSegment(segment)) {
          return { anchored: true, quiescent: false };
        }
        if (!skippingLargeIgnorableLine) {
          const fullLine = Buffer.concat(lineParts, lineBytes).toString("utf8");
          resetLineBuffer();
          if (!processLine(fullLine)) {
            return { anchored: true, quiescent: false };
          }
        } else {
          resetLineBuffer();
        }
      }
    }
  } catch {
    return { anchored: true, quiescent: false };
  }

  if (lineBytes > 0 || skippingLargeIgnorableLine || skippingPartialFirstLine) {
    return { anchored: true, quiescent: false };
  }
  return { anchored, quiescent: anchored && turnCompleted && tools.size === 0 };
}

export function claudeTranscriptFileIsQuiescent(
  filePath: string,
  sessionId: string,
  stopStartedAt: number,
  initialTailBytes = CLAUDE_IDLE_INITIAL_TAIL_BYTES,
): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    let windowBytes = Math.max(4096, initialTailBytes);
    for (;;) {
      const startOffset = size <= windowBytes ? 0 : size - windowBytes;
      const result = scanClaudeTranscriptWindow(
        fd,
        size,
        startOffset,
        sessionId,
        stopStartedAt,
      );
      if (
        result.anchored ||
        startOffset === 0 ||
        windowBytes >= CLAUDE_IDLE_MAX_TAIL_BYTES
      ) {
        return result.quiescent;
      }
      windowBytes = Math.min(CLAUDE_IDLE_MAX_TAIL_BYTES, windowBytes * 2);
    }
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
export type NativeActivityStart =
  | { kind: "discover" }
  | { kind: "start"; id: string }
  | { kind: "resume"; id: string; transcriptFile: string; offset: number };

export interface ResumedTranscriptBaseline {
  transcriptFile: string;
  offset: number;
}

export async function measureResumedTranscript(
  cli: ProviderNativeTerminal,
  env: NativeHarnessEnv,
  sessionId: string,
  options: {
    attempts?: number;
    delayMs?: number;
    measure?: (filePath: string) => number | null;
  } = {},
): Promise<ResumedTranscriptBaseline> {
  const attempts = options.attempts ?? 5;
  const delayMs = options.delayMs ?? 200;
  const measure = options.measure ?? fileSize;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let transcriptFile: string | null;
    try {
      transcriptFile = findNativeSessionFile(cli, env, sessionId);
    } catch {
      transcriptFile = null;
    }
    const offset = transcriptFile === null ? null : measure(transcriptFile);
    if (transcriptFile !== null && offset !== null) {
      return { transcriptFile, offset };
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(
    `bb could not read the ${cli.executable} transcript of session ${sessionId}, so it did not resume it.`,
  );
}

export class NativeActivityReader {
  private readonly tracker = new NativeActivityTracker();
  private readonly hookSource: HookRecordSource | null;
  private hookSequenceWatermark: number | null = null;
  private readonly hooksUnavailable: boolean;
  private unreadableHookRecords = 0;
  private transcriptTail: JsonlTail;
  private adoptedSessions = 0;
  private readonly adoptionAttempts = new Map<string, number>();
  private readonly knownSessions = new Set<string>();
  private awaitingBinding: boolean;
  private bindingHeld: unknown[] = [];
  private bindingHeldDropped = 0;
  private historyIncomplete = false;
  private droppedOpenQuestion = false;
  private trimmedOpenQuestion = false;
  private heldForeign: Array<{
    at: number;
    record: unknown;
    sessionId: string;
  }> = [];
  private transcriptFile: string | null;
  private sessionId: string | null;
  private currentTurn: string | null = null;
  private hookIdentityConfirmed = false;
  private suspended = false;
  private unconfirmedTranscriptOffset: number | null = null;
  private unconfirmedHookBoundaryEstablished = false;
  private unconfirmedHookCount = 0;
  private workingRecord: string | null = null;
  private transcriptPosition = 0;
  private evictedRecords: EvictedRecordIndex | null = null;
  private readonly recentEvictedIds = new Set<string>();
  private readonly knownTurns = new Set<string>();
  private readonly recordTurns = new Map<string, string | null>();
  private readonly recordParents = new Map<
    string,
    { parent: string | null; location: JsonlRecordLocation }
  >();
  private readonly completedTurns = new Map<string, string>();

  private sessionStartedAt: string | null = null;
  private resumedTranscriptFile: string | null = null;
  private claudeStop: {
    file: string;
    sessionId: string;
    startedAt: number;
    observedAt: number;
  } | null = null;
  private claudeIdleTranscript: { key: string; quiescent: boolean } | null =
    null;

  constructor(
    private readonly cli: ProviderNativeTerminal,
    private readonly env: NativeHarnessEnv,
    hookSource: HookSource,
    start: NativeActivityStart,
    private readonly onUnconfirmedIdentity?: (total: number) => void,
    private readonly onUnconfirmedHookIdentity?: (
      reason:
        | "missing-session"
        | "foreign-session"
        | "held-overflow"
        | "unreadable-record"
        | "unsequenced-late-record"
        | "superseded-late-record",
      total: number,
    ) => void,
    private readonly onSessionAdopted?: (
      sessionId: string,
      previousSessionId: string,
    ) => void,
  ) {
    this.hookSource = hookRecordSource(hookSource);
    this.hooksUnavailable = hookSourceIsUnavailable(hookSource);
    this.awaitingBinding = start.kind === "discover";
    if (start.kind !== "discover") this.knownSessions.add(start.id);
    if (start.kind === "resume") {
      this.sessionId = start.id;
      this.transcriptFile = start.transcriptFile;
      this.resumedTranscriptFile = start.transcriptFile;
      this.transcriptTail = new JsonlTail(start.offset);
    } else {
      this.sessionId = start.kind === "start" ? start.id : null;
      this.transcriptFile = this.findTranscript();
      this.transcriptTail = new JsonlTail(0);
    }
  }

  takeSessionStarted(): string | null {
    const started = this.sessionStartedAt;
    this.sessionStartedAt = null;
    return started;
  }

  sessionDiscovered(sessionId: string): void {
    this.awaitingBinding = false;
    this.sessionId = sessionId;
  }

  sessionRebound(sessionId: string): void {
    if (this.sessionId === sessionId) this.awaitingBinding = false;
  }

  suspend(): void {
    this.suspended = true;
    this.bindingHeld = [];
    this.hookIdentityConfirmed = false;
    this.resumedTranscriptFile = null;
    this.claudeStop = null;
    this.claudeIdleTranscript = null;
  }

  read(): NativeActivityReport[] {
    const activity = this.cli.activity;
    if (activity === undefined || this.suspended) return [];
    const reports: NativeActivityReport[] = [];
    const push = (
      report: NativeActivityReport | null,
      origin: { answered: boolean; transcript: boolean },
    ): void => {
      if (report === null) return;
      if (this.hooksUnavailable && report.state === "working") return;
      if (this.droppedOpenQuestion && report.state === "working") {
        if (origin.answered) {
          reports.push({ ...report, confirms: false });
          return;
        }
        if (report.prompt === null || origin.transcript) return;
      }
      reports.push(report);
    };
    const hooks = activity.hooks;
    if (hooks !== undefined && this.hookSource !== null) {
      const unconfirmedHookReasons = new Set<
        | "missing-session"
        | "foreign-session"
        | "unsequenced-late-record"
        | "superseded-late-record"
      >();
      const spooled = this.hookSource.read();
      if (spooled.sequenceWatermark !== undefined) {
        this.hookSequenceWatermark = spooled.sequenceWatermark;
      }
      const arrived = [
        ...(spooled.late ?? []).map(({ record }) => record),
        ...spooled.records,
      ].sort(
        (left, right) =>
          (hookSequenceOf(left) ?? 0) - (hookSequenceOf(right) ?? 0),
      );
      const unreadable = spooled.unreadable;
      if (unreadable > 0) {
        this.unreadableHookRecords += unreadable;
        this.droppedOpenQuestion = true;
        this.historyIncomplete = true;
        this.onUnconfirmedHookIdentity?.(
          "unreadable-record",
          this.unreadableHookRecords,
        );
      }
      if (this.awaitingBinding) this.holdUntilBound(arrived);
      const incoming = this.awaitingBinding ? [] : arrived;
      const replayed = this.awaitingBinding ? [] : this.releaseBoundRecords();
      const queue = [
        ...replayed.map((record) => ({ record, fresh: false })),
        ...[...this.takeAdoptableHeldRecords(), ...incoming].map((record) => ({
          record,
          fresh: true,
        })),
      ];
      for (const { record, fresh } of queue) {
        if (this.awaitingBinding) {
          this.holdUntilBound([record]);
          continue;
        }
        if (hooks.sessionIdField !== undefined) {
          const hookSession = this.stringField(record, hooks.sessionIdField);
          let reason: "missing-session" | "foreign-session" | null =
            hookSession === null
              ? "missing-session"
              : hookSession !== this.sessionId
                ? "foreign-session"
                : null;
          if (reason === "foreign-session" && hookSession !== null) {
            if (this.adoptSession(hookSession)) {
              if (this.awaitingBinding) {
                this.holdUntilBound([record]);
                continue;
              }
              reason = null;
            } else this.holdForeignRecord(record, hookSession);
          }
          if (reason !== null) {
            if (
              this.hookIdentityConfirmed ||
              !this.unconfirmedHookBoundaryEstablished
            ) {
              this.unconfirmedTranscriptOffset = this.currentTranscriptSize();
              this.unconfirmedHookBoundaryEstablished = true;
            }
            this.hookIdentityConfirmed = false;
            this.unconfirmedHookCount += 1;
            unconfirmedHookReasons.add(reason);
            continue;
          }
        }
        const hookEvent = readRecordField(record, "hook_event_name");
        const isStartedHook =
          typeof hookEvent === "string" &&
          hooks.started?.includes(hookEvent) === true;
        if (activity.idleReapEvidence === "claude-stop-v1" && !isStartedHook) {
          this.resumedTranscriptFile = null;
          this.claudeStop = null;
          this.claudeIdleTranscript = null;
          const file = readRecordField(record, "transcript_path");
          const publishedAt = hookPublishedAtOf(record);
          const tasks = readRecordField(record, "background_tasks");
          const crons = readRecordField(record, "session_crons");
          if (
            hookEvent === "Stop" &&
            fresh &&
            !isLateHookRecord(record) &&
            this.sessionId !== null &&
            readRecordField(record, "session_id") === this.sessionId &&
            typeof file === "string" &&
            publishedAt !== null &&
            Array.isArray(tasks) &&
            tasks.length === 0 &&
            Array.isArray(crons) &&
            crons.length === 0
          ) {
            this.claudeStop = {
              file,
              sessionId: this.sessionId,
              startedAt: publishedAt,
              observedAt: Date.now(),
            };
          }
        }
        if (isStartedHook) {
          this.sessionStartedAt = this.sessionId;
          if (
            fresh &&
            !isLateHookRecord(record) &&
            !this.unconfirmedHookBoundaryEstablished &&
            this.unconfirmedHookCount === 0
          ) {
            if (hooks.sessionIdField !== undefined) {
              this.confirmHookIdentity();
            }
            if (
              activity.idleReapEvidence === "claude-stop-v1" &&
              this.resumedTranscriptFile !== null &&
              this.sessionId !== null &&
              this.claudeStop === null
            ) {
              const tasks = readRecordField(record, "background_tasks");
              const crons = readRecordField(record, "session_crons");
              const noTasks =
                tasks === undefined ||
                (Array.isArray(tasks) && tasks.length === 0);
              const noCrons =
                crons === undefined ||
                (Array.isArray(crons) && crons.length === 0);
              if (noTasks && noCrons) {
                this.claudeStop = {
                  file: this.resumedTranscriptFile,
                  sessionId: this.sessionId,
                  startedAt: 0,
                  observedAt: Date.now(),
                };
                this.claudeIdleTranscript = null;
              }
              this.resumedTranscriptFile = null;
            }
          }
          continue;
        }
        const signal = classifyHookRecord(hooks, record);
        const hookSequence = hookSequenceOf(record);
        if (
          isLateHookRecord(record) &&
          !this.tracker.acceptsLate(
            signal,
            hookStartedAtSecondsOf(record) ?? 0,
            hookSequence,
          )
        ) {
          if (this.tracker.lateSequenceIsUnconfirmed(hookSequence)) {
            if (
              this.hookIdentityConfirmed ||
              !this.unconfirmedHookBoundaryEstablished
            ) {
              this.unconfirmedTranscriptOffset = this.currentTranscriptSize();
              this.unconfirmedHookBoundaryEstablished = true;
            }
            this.droppedOpenQuestion = true;
            this.historyIncomplete = true;
            this.unconfirmedHookCount += 1;
            unconfirmedHookReasons.add(
              this.tracker.lateSequenceIsUnsequenced(hookSequence)
                ? "unsequenced-late-record"
                : "superseded-late-record",
            );
          }
          continue;
        }
        if (
          signal.state === "idle" ||
          (signal.state === "working" && signal.prompt !== null)
        ) {
          this.droppedOpenQuestion = false;
        }
        const turn =
          hooks.turnId === undefined
            ? null
            : this.stringField(record, hooks.turnId);
        if (turn !== null && signal.state === "working") {
          if (this.completedTurns.has(turn)) continue;
          if (this.currentTurn !== turn && this.knownTurns.has(turn)) continue;
          this.currentTurn = turn;
          this.rememberTurn(turn);
        }
        const report = this.tracker.apply(
          signal,
          hookSequence ?? this.hookSequenceWatermark,
        );
        if (fresh && signal.state !== null && !this.droppedOpenQuestion) {
          this.historyIncomplete = false;
        }
        if (
          hooks.sessionIdField !== undefined &&
          (signal.state !== null ||
            (report !== null &&
              (signal.question !== undefined || signal.answered !== undefined)))
        ) {
          this.confirmHookIdentity();
        }
        push(report, {
          answered: signal.answered !== undefined,
          transcript: false,
        });
      }
      for (const reason of unconfirmedHookReasons) {
        this.onUnconfirmedHookIdentity?.(reason, this.unconfirmedHookCount);
      }
    }
    const transcript = activity.transcript;
    if (transcript === undefined || this.awaitingBinding) return reports;
    this.transcriptFile ??= this.findTranscript();
    if (this.transcriptFile === null) return reports;
    if (
      !this.hookIdentityConfirmed &&
      this.unconfirmedTranscriptOffset === Number.POSITIVE_INFINITY
    ) {
      this.unconfirmedTranscriptOffset =
        fileSize(this.transcriptFile) ?? Number.POSITIVE_INFINITY;
    }
    this.transcriptTail.readRecords(this.transcriptFile, (record, location) => {
      if (
        !this.hookIdentityConfirmed &&
        this.unconfirmedTranscriptOffset !== null &&
        location.offset < this.unconfirmedTranscriptOffset
      ) {
        return;
      }
      const signal = classifyTranscriptRecord(transcript, record);
      const identified = this.identifyTranscript(record, signal, location);
      if (
        activity.idleReapEvidence === "claude-stop-v1" &&
        (identified.state !== null ||
          identified.question !== undefined ||
          identified.answered !== undefined)
      ) {
        this.resumedTranscriptFile = null;
        this.claudeStop = null;
        this.claudeIdleTranscript = null;
      }
      const report = this.tracker.apply(identified, this.hookSequenceWatermark);
      if (
        this.cli.activity?.hooks?.sessionIdField !== undefined &&
        (identified.state !== null ||
          (report !== null &&
            (identified.question !== undefined ||
              identified.answered !== undefined)))
      ) {
        this.confirmHookIdentity();
      }
      push(report, {
        answered: identified.answered !== undefined,
        transcript: true,
      });
    });
    return reports;
  }

  heartbeat(): NativeActivityReport | null {
    if (
      this.suspended ||
      this.historyIncomplete ||
      this.hooksUnavailable ||
      this.awaitingBinding
    ) {
      return null;
    }
    if (
      this.cli.activity?.hooks?.sessionIdField !== undefined &&
      !this.hookIdentityConfirmed
    ) {
      return null;
    }
    return this.tracker.heartbeat();
  }

  claudeIdleEvidence(): { nativeSessionId: string; activityAt: number } | null {
    const stop = this.claudeStop;
    const file = this.transcriptFile;
    if (
      stop === null ||
      file === null ||
      file !== stop.file ||
      stop.sessionId !== this.sessionId ||
      this.suspended ||
      this.historyIncomplete ||
      this.hooksUnavailable ||
      this.awaitingBinding ||
      (this.cli.activity?.hooks?.sessionIdField !== undefined &&
        !this.hookIdentityConfirmed) ||
      this.tracker.heartbeat() !== null
    )
      return null;
    try {
      const stat = statSync(file);
      const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (this.claudeIdleTranscript?.key !== key) {
        this.claudeIdleTranscript = {
          key,
          quiescent: claudeTranscriptFileIsQuiescent(
            file,
            stop.sessionId,
            stop.startedAt,
          ),
        };
      }
      return this.claudeIdleTranscript.quiescent
        ? {
            nativeSessionId: stop.sessionId,
            activityAt: Math.max(stop.observedAt, stat.mtimeMs),
          }
        : null;
    } catch {
      return null;
    }
  }

  finish(): NativeActivityReport | null {
    return this.tracker.finish();
  }

  private findTranscript(): string | null {
    if (this.sessionId === null) return null;
    try {
      return findNativeSessionFile(this.cli, this.env, this.sessionId);
    } catch {
      return null;
    }
  }

  private currentTranscriptSize(): number {
    const file = this.transcriptFile ?? this.findTranscript();
    if (file === null) return Number.POSITIVE_INFINITY;
    return fileSize(file) ?? Number.POSITIVE_INFINITY;
  }

  private continuationNames(sessionId: string): boolean {
    const rule = this.cli.activity?.transcript?.continuation;
    if (rule === undefined || this.transcriptFile === null) return false;
    return readTailJsonlRecords(this.transcriptFile).some(
      (record) =>
        recordMatches(rule.match, record) &&
        readRecordField(record, rule.nextSessionId) === sessionId,
    );
  }

  private adoptSession(sessionId: string): boolean {
    if (
      this.awaitingBinding ||
      this.adoptedSessions >= MAX_SESSION_ADOPTIONS ||
      this.knownSessions.has(sessionId) ||
      this.sessionId === null ||
      !SESSION_ID_PATTERN.test(sessionId)
    ) {
      return false;
    }
    const now = Date.now();
    const previousAttempt = this.adoptionAttempts.get(sessionId);
    if (
      previousAttempt !== undefined &&
      now - previousAttempt < ADOPTION_RETRY_AFTER_MS
    ) {
      return false;
    }
    this.adoptionAttempts.set(sessionId, now);
    if (this.adoptionAttempts.size > MAX_ADOPTION_ATTEMPTS_TRACKED) {
      const oldest = this.adoptionAttempts.keys().next().value;
      if (oldest !== undefined) this.adoptionAttempts.delete(oldest);
    }
    if (!this.continuationNames(sessionId)) return false;
    let file: string | null;
    try {
      file = findNativeSessionFile(this.cli, this.env, sessionId);
    } catch {
      return false;
    }
    if (file === null) return false;
    const previousSessionId = this.sessionId;
    this.adoptedSessions += 1;
    this.knownSessions.add(sessionId);
    this.sessionId = sessionId;
    this.transcriptFile = file;
    this.resumedTranscriptFile = null;
    this.claudeStop = null;
    this.claudeIdleTranscript = null;
    this.transcriptTail = new JsonlTail(fileSize(file) ?? 0);
    this.unconfirmedTranscriptOffset = null;
    this.unconfirmedHookBoundaryEstablished = false;
    this.currentTurn = null;
    this.workingRecord = null;
    this.awaitingBinding = this.onSessionAdopted !== undefined;
    this.onSessionAdopted?.(sessionId, previousSessionId);
    return true;
  }

  private holdUntilBound(records: unknown[]): void {
    this.bindingHeld.push(...records);
    const excess = this.bindingHeld.length - MAX_HELD_FOREIGN_RECORDS;
    if (excess > 0) {
      const hooks = this.cli.activity?.hooks;
      for (const record of this.bindingHeld.splice(0, excess)) {
        if (
          hooks !== undefined &&
          classifyHookRecord(hooks, record).question !== undefined
        ) {
          this.trimmedOpenQuestion = true;
        }
      }
      this.bindingHeldDropped += excess;
    }
  }

  private releaseBoundRecords(): unknown[] {
    if (this.bindingHeld.length === 0 && this.bindingHeldDropped === 0) {
      return [];
    }
    const released = this.bindingHeld;
    const dropped = this.bindingHeldDropped;
    this.bindingHeld = [];
    this.bindingHeldDropped = 0;
    if (dropped > 0) {
      this.historyIncomplete = true;
      if (this.trimmedOpenQuestion) this.droppedOpenQuestion = true;
      this.trimmedOpenQuestion = false;
      this.onUnconfirmedHookIdentity?.("held-overflow", dropped);
    }
    return released;
  }

  private holdForeignRecord(record: unknown, sessionId: string): void {
    if (this.knownSessions.has(sessionId)) return;
    const now = Date.now();
    this.heldForeign = this.heldForeign.filter(
      (held) => now - held.at < HELD_FOREIGN_RECORD_TTL_MS,
    );
    this.heldForeign.push({ at: now, record, sessionId });
    if (this.heldForeign.length > MAX_HELD_FOREIGN_RECORDS) {
      this.heldForeign.splice(
        0,
        this.heldForeign.length - MAX_HELD_FOREIGN_RECORDS,
      );
    }
  }

  private takeAdoptableHeldRecords(): unknown[] {
    if (this.heldForeign.length === 0) return [];
    for (const sessionId of new Set(this.heldForeign.map((h) => h.sessionId))) {
      if (!this.adoptSession(sessionId)) continue;
      const released = this.heldForeign
        .filter((held) => held.sessionId === sessionId)
        .map((held) => held.record);
      this.heldForeign = this.heldForeign.filter(
        (held) => held.sessionId !== sessionId,
      );
      return released;
    }
    return [];
  }

  private confirmHookIdentity(): void {
    this.hookIdentityConfirmed = true;
    this.unconfirmedTranscriptOffset = null;
    this.unconfirmedHookBoundaryEstablished = false;
  }

  private stringField(record: unknown, field: string): string | null {
    const value = readRecordField(record, field);
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  private identifyTranscript(
    record: unknown,
    signal: NativeActivitySignal,
    location: JsonlRecordLocation,
  ): NativeActivitySignal {
    const identity = this.cli.activity?.transcript?.identity;
    if (identity === undefined) return signal;
    this.transcriptPosition += 1;
    const ignored = { state: null, prompt: null };
    const id = this.stringField(record, identity.recordId);
    if (id === null || this.recordTurns.has(id)) return ignored;
    if (identity.timestamp !== undefined) {
      const value = this.stringField(record, identity.timestamp);
      if (value === null || !Number.isFinite(Date.parse(value))) return ignored;
    }
    if (
      this.recentEvictedIds.has(id) ||
      (this.transcriptFile !== null &&
        this.evictedRecords?.has(id, this.transcriptFile) === true)
    ) {
      return ignored;
    }
    const parent = this.stringField(record, identity.parentId);
    const turn =
      this.stringField(record, identity.turnId) ??
      (parent === null ? null : (this.recordTurns.get(parent) ?? null));
    const completed = turn === null ? undefined : this.completedTurns.get(turn);
    const retainedParent =
      completed !== undefined &&
      parent !== null &&
      (parent === completed || this.descendsFrom(parent, completed))
        ? completed
        : parent;
    this.recordTurns.set(id, turn);
    this.recordParents.set(id, {
      parent: retainedParent,
      location,
    });
    this.pruneRecords();
    if (signal.question !== undefined || signal.answered !== undefined) {
      return turn === null ||
        this.currentTurn === null ||
        this.currentTurn === turn
        ? signal
        : ignored;
    }
    if (turn === null || signal.state === null) return ignored;
    if (this.currentTurn !== turn) {
      if (
        this.currentTurn !== null &&
        this.cli.activity?.hooks?.turnId !== undefined
      ) {
        return ignored;
      }
      if (signal.state !== "working" || this.knownTurns.has(turn))
        return ignored;
      this.currentTurn = turn;
      this.rememberTurn(turn);
    }
    if (completed !== undefined) {
      if (signal.state !== "working" || !this.descendsFrom(id, completed)) {
        return ignored;
      }
      this.completedTurns.delete(turn);
    }
    if (signal.state === "idle") this.completedTurns.set(turn, id);
    if (signal.state === "working") this.workingRecord = id;
    return signal;
  }

  private rememberTurn(turn: string): void {
    this.knownTurns.add(turn);
    if (this.knownTurns.size <= MAX_RETAINED_TURNS) return;
    const expired = this.knownTurns.values().next().value;
    if (expired !== undefined) {
      this.knownTurns.delete(expired);
      this.completedTurns.delete(expired);
    }
  }

  private pruneRecords(): void {
    if (this.recordTurns.size <= MAX_RETAINED_RECORDS) return;
    for (const [id, turn] of this.recordTurns) {
      if (
        id === this.workingRecord ||
        (turn !== null && this.completedTurns.get(turn) === id)
      ) {
        continue;
      }
      const record = this.recordParents.get(id);
      if (record !== undefined) {
        const identity = this.cli.activity?.transcript?.identity;
        if (identity !== undefined) {
          this.evictedRecords ??= new EvictedRecordIndex(
            identity.recordId,
            this.onUnconfirmedIdentity,
          );
          this.evictedRecords.add(id, record.location);
        }
        this.recentEvictedIds.add(id);
        if (this.recentEvictedIds.size > MAX_RECENT_EVICTED_IDS) {
          const expired = this.recentEvictedIds.values().next().value;
          if (expired !== undefined) this.recentEvictedIds.delete(expired);
        }
      }
      this.recordTurns.delete(id);
      this.recordParents.delete(id);
      break;
    }
  }

  private descendsFrom(id: string, ancestor: string): boolean {
    const visited = new Set<string>();
    let parent = this.recordParents.get(id)?.parent ?? null;
    while (parent !== null && !visited.has(parent)) {
      if (parent === ancestor) return true;
      visited.add(parent);
      parent = this.recordParents.get(parent)?.parent ?? null;
    }
    return false;
  }
}
