import { sql } from "drizzle-orm";
import {
  prepareCachedQuery,
  rootConnectionOf,
  type DbConnection,
  type DbQueryConnection,
} from "./connection.js";

export interface NativeTerminalThreadRecord {
  threadId: string;
  providerId: string;
  nativeSessionId: string | null;
  terminalSessionId: string | null;
  terminalStatus: string | null;
  terminalCreatedAt: number | null;
  terminalLastUserInputAt: number | null;
  terminalCleanExit: boolean;
  awaitingSessionStart: boolean;
  lostIdleTerminalSessionId: string | null;
  lastEvidenceAt: number | null;
  lastEvidenceKind: "holder-report" | "transcript" | null;
  lastToolCallAt: number | null;
  lastToolCallSessionId: string | null;
  initialPrompt: string | null;
  prompt: string | null;
  model: string | null;
  createdAt: number;
  updatedAt: number;
}

const CLEAN_EXIT_COLUMN = `CASE
  WHEN t.status = 'exited' AND t.close_reason = 'process-exit' AND t.exit_code = 0
  THEN 1 ELSE 0
END AS terminalCleanExit`;

const AWAITING_SESSION_START_COLUMN = `CASE
  WHEN n.session_start_awaited_terminal_id IS NOT NULL
    AND n.session_start_awaited_terminal_id = n.terminal_session_id
  THEN 1 ELSE 0
END AS awaitingSessionStart`;

const SELECT_COLUMNS = `n.thread_id AS threadId, n.provider_id AS providerId, n.native_session_id AS nativeSessionId,
  n.terminal_session_id AS terminalSessionId, t.status AS terminalStatus, t.created_at AS terminalCreatedAt, t.last_user_input_at AS terminalLastUserInputAt, ${CLEAN_EXIT_COLUMN}, ${AWAITING_SESSION_START_COLUMN}, n.lost_idle_terminal_session_id AS lostIdleTerminalSessionId, n.last_evidence_at AS lastEvidenceAt,
  n.last_evidence_kind AS lastEvidenceKind,
  n.last_tool_call_at AS lastToolCallAt, n.last_tool_call_session_id AS lastToolCallSessionId,
  n.initial_prompt AS initialPrompt, n.prompt, n.model,
  n.created_at AS createdAt, n.updated_at AS updatedAt`;

type RawNativeTerminalThreadRow<
  T extends { terminalCleanExit: boolean; awaitingSessionStart: boolean },
> = Omit<T, "terminalCleanExit" | "awaitingSessionStart"> & {
  terminalCleanExit: number;
  awaitingSessionStart: number;
};

function mapTerminalCleanExit<
  T extends { terminalCleanExit: boolean; awaitingSessionStart: boolean },
>(row: RawNativeTerminalThreadRow<T>): T {
  return {
    ...row,
    terminalCleanExit: row.terminalCleanExit === 1,
    awaitingSessionStart: row.awaitingSessionStart === 1,
  } as unknown as T;
}

export const STAGED_SESSION_START_AWAITED_TERMINAL_ID_COLUMN =
  "_bb_session_start_awaited_terminal_id_pending";

export function recoverStagedSessionStartAwaitedTerminalIdColumn(
  db: DbConnection,
): void {
  const columns = db.$client
    .prepare(`PRAGMA table_info(fork_native_terminal_threads)`)
    .all() as Array<{ name: string }>;
  if (
    !columns.some(
      (column) =>
        column.name === STAGED_SESSION_START_AWAITED_TERMINAL_ID_COLUMN,
    )
  ) {
    return;
  }
  if (
    !columns.some(
      (column) => column.name === "session_start_awaited_terminal_id",
    )
  ) {
    db.$client.exec(
      `ALTER TABLE fork_native_terminal_threads RENAME COLUMN ${STAGED_SESSION_START_AWAITED_TERMINAL_ID_COLUMN} TO session_start_awaited_terminal_id`,
    );
    return;
  }
  db.$client.transaction(() => {
    db.$client.exec(
      `UPDATE fork_native_terminal_threads
       SET session_start_awaited_terminal_id = ${STAGED_SESSION_START_AWAITED_TERMINAL_ID_COLUMN}
       WHERE session_start_awaited_terminal_id IS NULL
         AND ${STAGED_SESSION_START_AWAITED_TERMINAL_ID_COLUMN} IS NOT NULL;
       ALTER TABLE fork_native_terminal_threads DROP COLUMN ${STAGED_SESSION_START_AWAITED_TERMINAL_ID_COLUMN};`,
    );
  })();
}

export function ensureNativeTerminalThreadsTable(db: DbConnection): void {
  db.$client.exec(`
    CREATE TABLE IF NOT EXISTS fork_native_terminal_threads (
      thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL,
      native_session_id TEXT,
      terminal_session_id TEXT,
      last_evidence_kind TEXT,
      initial_prompt TEXT,
      prompt TEXT,
      model TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS fork_native_terminal_threads_session_idx
      ON fork_native_terminal_threads (provider_id, native_session_id)
      WHERE native_session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS fork_native_terminal_tool_credentials (
      thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      terminal_session_id TEXT NOT NULL,
      credential_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  recoverStagedSessionStartAwaitedTerminalIdColumn(db);
  const columns = db.$client
    .prepare(`PRAGMA table_info(fork_native_terminal_threads)`)
    .all() as Array<{ name: string }>;
  if (
    !columns.some((column) => column.name === "lost_idle_terminal_session_id")
  ) {
    db.$client.exec(
      "ALTER TABLE fork_native_terminal_threads ADD COLUMN lost_idle_terminal_session_id TEXT",
    );
  }
  if (!columns.some((column) => column.name === "initial_images")) {
    db.$client.exec(
      `ALTER TABLE fork_native_terminal_threads ADD COLUMN initial_images TEXT`,
    );
  }
  if (!columns.some((column) => column.name === "last_evidence_at")) {
    db.$client.exec(
      `ALTER TABLE fork_native_terminal_threads ADD COLUMN last_evidence_at INTEGER`,
    );
  }
  if (!columns.some((column) => column.name === "last_evidence_kind")) {
    db.$client.exec(
      "ALTER TABLE fork_native_terminal_threads ADD COLUMN last_evidence_kind TEXT",
    );
  }
  db.$client.exec(
    "UPDATE fork_native_terminal_threads SET last_evidence_kind = 'holder-report' WHERE last_evidence_at IS NOT NULL AND last_evidence_kind IS NULL",
  );
  if (!columns.some((column) => column.name === "last_tool_call_at")) {
    db.$client.exec(
      `ALTER TABLE fork_native_terminal_threads ADD COLUMN last_tool_call_at INTEGER`,
    );
  }
  if (!columns.some((column) => column.name === "last_tool_call_session_id")) {
    db.$client.exec(
      `ALTER TABLE fork_native_terminal_threads ADD COLUMN last_tool_call_session_id TEXT`,
    );
  }
  if (!columns.some((column) => column.name === "prompt")) {
    db.$client.exec(
      `ALTER TABLE fork_native_terminal_threads ADD COLUMN prompt TEXT`,
    );
  }
  db.$client.exec(
    `UPDATE fork_native_terminal_threads SET prompt = initial_prompt WHERE prompt IS NULL AND initial_prompt IS NOT NULL`,
  );
  if (
    !columns.some(
      (column) => column.name === "session_start_awaited_terminal_id",
    )
  ) {
    db.$client.exec(
      "ALTER TABLE fork_native_terminal_threads ADD COLUMN session_start_awaited_terminal_id TEXT",
    );
  }
}

export function createNativeTerminalThread(
  db: DbConnection,
  args: {
    threadId: string;
    providerId: string;
    nativeSessionId: string | null;
    initialPrompt: string | null;
    initialImages: readonly string[];
    model: string | null;
  },
): NativeTerminalThreadRecord {
  const now = Date.now();
  db.$client
    .prepare(
      `INSERT INTO fork_native_terminal_threads
         (thread_id, provider_id, native_session_id, terminal_session_id, initial_prompt, prompt, initial_images, model, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      args.threadId,
      args.providerId,
      args.nativeSessionId,
      args.initialPrompt,
      args.initialPrompt,
      args.initialImages.length === 0
        ? null
        : JSON.stringify(args.initialImages),
      args.model,
      now,
      now,
    );
  return {
    threadId: args.threadId,
    providerId: args.providerId,
    nativeSessionId: args.nativeSessionId,
    terminalSessionId: null,
    terminalStatus: null,
    terminalCreatedAt: null,
    terminalLastUserInputAt: null,
    terminalCleanExit: false,
    awaitingSessionStart: false,
    lostIdleTerminalSessionId: null,
    lastEvidenceAt: null,
    lastEvidenceKind: null,
    lastToolCallAt: null,
    lastToolCallSessionId: null,
    initialPrompt: args.initialPrompt,
    prompt: args.initialPrompt,
    model: args.model,
    createdAt: now,
    updatedAt: now,
  };
}

function prepareGetNativeTerminalThread(db: DbQueryConnection) {
  return (db as DbConnection).$client.prepare<
    [string],
    RawNativeTerminalThreadRow<NativeTerminalThreadRecord>
  >(
    `SELECT ${SELECT_COLUMNS}
     FROM fork_native_terminal_threads n
     LEFT JOIN terminal_sessions t ON t.id = n.terminal_session_id
     WHERE n.thread_id = ?`,
  );
}

export function getNativeTerminalThread(
  db: DbConnection,
  threadId: string,
): NativeTerminalThreadRecord | null {
  const row = prepareCachedQuery(db, prepareGetNativeTerminalThread).get(
    threadId,
  );
  return row === undefined ? null : mapTerminalCleanExit(row);
}

export function findNativeTerminalThreadBySession(
  db: DbConnection,
  args: { providerId: string; nativeSessionId: string },
): NativeTerminalThreadRecord | null {
  const row = db.$client
    .prepare(
      `SELECT ${SELECT_COLUMNS}
       FROM fork_native_terminal_threads n
       LEFT JOIN terminal_sessions t ON t.id = n.terminal_session_id
       WHERE n.provider_id = ? AND n.native_session_id = ?`,
    )
    .get(args.providerId, args.nativeSessionId) as
    | RawNativeTerminalThreadRow<NativeTerminalThreadRecord>
    | undefined;
  return row === undefined ? null : mapTerminalCleanExit(row);
}

export function deleteNativeTerminalThread(
  db: DbConnection,
  threadId: string,
): void {
  db.$client
    .prepare(`DELETE FROM fork_native_terminal_threads WHERE thread_id = ?`)
    .run(threadId);
}

function prepareIsNativeTerminalThread(db: DbQueryConnection) {
  return (db as DbConnection).$client.prepare<[string], { present: number }>(
    `SELECT 1 AS present FROM fork_native_terminal_threads WHERE thread_id = ?`,
  );
}

export function isNativeTerminalThread(
  db: DbQueryConnection,
  threadId: string,
): boolean {
  const root = rootConnectionOf(db);
  if (root !== undefined) {
    return (
      prepareCachedQuery(root, prepareIsNativeTerminalThread).get(threadId) !==
      undefined
    );
  }
  return (
    db.get(
      sql`SELECT 1 AS present FROM fork_native_terminal_threads WHERE thread_id = ${threadId}`,
    ) !== undefined
  );
}

function prepareListNativeTerminalThreadIds(db: DbQueryConnection) {
  return (db as DbConnection).$client.prepare<[string], { threadId: string }>(
    `SELECT thread_id AS threadId FROM fork_native_terminal_threads
     WHERE thread_id IN (SELECT value FROM json_each(?))`,
  );
}

export function listNativeTerminalThreadIds(
  db: DbConnection,
  threadIds: readonly string[],
): Set<string> {
  if (threadIds.length === 0) return new Set();
  const rows = prepareCachedQuery(
    db,
    prepareListNativeTerminalThreadIds,
  ).all(JSON.stringify(threadIds));
  return new Set(rows.map((row) => row.threadId));
}

function prepareListNativeTerminalThreadsByIds(db: DbQueryConnection) {
  return (db as DbConnection).$client.prepare<[string], unknown>(
    `SELECT n.thread_id AS threadId, n.provider_id AS providerId,
       n.native_session_id AS nativeSessionId,
       n.terminal_session_id AS terminalSessionId,
       t.status AS terminalStatus,
       t.created_at AS terminalCreatedAt,
       t.last_user_input_at AS terminalLastUserInputAt,
       ${CLEAN_EXIT_COLUMN},
       ${AWAITING_SESSION_START_COLUMN},
       n.lost_idle_terminal_session_id AS lostIdleTerminalSessionId,
       n.last_evidence_at AS lastEvidenceAt,
       n.last_evidence_kind AS lastEvidenceKind,
       n.last_tool_call_at AS lastToolCallAt,
       n.last_tool_call_session_id AS lastToolCallSessionId,
       n.updated_at AS updatedAt
     FROM fork_native_terminal_threads n
     LEFT JOIN terminal_sessions t ON t.id = n.terminal_session_id
     WHERE n.thread_id IN (SELECT value FROM json_each(?))`,
  );
}

export function listNativeTerminalThreadsByIds(
  db: DbConnection,
  threadIds: readonly string[],
): Pick<
  NativeTerminalThreadRecord,
  | "threadId"
  | "providerId"
  | "terminalSessionId"
  | "terminalStatus"
  | "terminalCreatedAt"
  | "terminalLastUserInputAt"
  | "terminalCleanExit"
  | "awaitingSessionStart"
  | "lostIdleTerminalSessionId"
  | "lastEvidenceAt"
  | "lastEvidenceKind"
  | "lastToolCallAt"
  | "lastToolCallSessionId"
  | "nativeSessionId"
  | "updatedAt"
>[] {
  if (threadIds.length === 0) return [];
  type ListedNativeTerminalThread = Pick<
    NativeTerminalThreadRecord,
    | "threadId"
    | "providerId"
    | "terminalSessionId"
    | "terminalStatus"
    | "terminalCreatedAt"
    | "terminalLastUserInputAt"
    | "terminalCleanExit"
    | "awaitingSessionStart"
    | "lostIdleTerminalSessionId"
    | "lastEvidenceAt"
    | "lastEvidenceKind"
    | "lastToolCallAt"
    | "lastToolCallSessionId"
    | "nativeSessionId"
    | "updatedAt"
  >;
  const rows = prepareCachedQuery(db, prepareListNativeTerminalThreadsByIds).all(
    JSON.stringify(threadIds),
  ) as RawNativeTerminalThreadRow<ListedNativeTerminalThread>[];
  return rows.map(mapTerminalCleanExit);
}

export function listNativeTerminalThreadsWithDisconnectedTerminal(
  db: DbConnection,
  hostId: string,
): string[] {
  const rows = db.$client
    .prepare(
      `SELECT n.thread_id AS threadId
       FROM fork_native_terminal_threads n
       JOIN terminal_sessions t ON t.id = n.terminal_session_id
       JOIN threads th ON th.id = n.thread_id
       WHERE t.host_id = ?
         AND th.archived_at IS NULL
         AND th.deleted_at IS NULL
         AND (
           t.status = 'disconnected'
           OR (t.status = 'exited' AND t.close_reason = 'thread-archived')
         )`,
    )
    .all(hostId) as { threadId: string }[];
  return rows.map((row) => row.threadId);
}

export function listNativeTerminalThreadsNeedingStatusCheck(
  db: DbConnection,
  args: { evidenceFreshAfter: number; limit: number },
): string[] {
  const rows = db.$client
    .prepare(
      `SELECT n.thread_id AS threadId
       FROM fork_native_terminal_threads n
       JOIN threads th ON th.id = n.thread_id
       LEFT JOIN terminal_sessions t ON t.id = n.terminal_session_id
       WHERE (
           th.status IN ('active', 'idle')
           OR (th.status = 'error' AND COALESCE(t.status, '') IN ('starting', 'running'))
         )
         AND th.provider_id = n.provider_id
         AND th.archived_at IS NULL
         AND th.deleted_at IS NULL
         AND (n.last_evidence_at IS NULL OR n.last_evidence_at < ?)
         AND NOT (
           th.status = 'idle'
           AND COALESCE(t.status, '') = 'exited'
           AND (
             COALESCE(t.close_reason, '') NOT IN ('daemon-disconnect', 'thread-archived', 'process-exit')
             OR (t.close_reason = 'process-exit' AND t.exit_code = 0)
           )
         )
       ORDER BY n.last_evidence_at IS NOT NULL, n.last_evidence_at, n.thread_id
       LIMIT ?`,
    )
    .all(args.evidenceFreshAfter, args.limit) as { threadId: string }[];
  return rows.map((row) => row.threadId);
}

export function setNativeTerminalThreadTerminal(
  db: DbConnection,
  args: { threadId: string; terminalSessionId: string },
): void {
  db.$client
    .prepare(
      `UPDATE fork_native_terminal_threads SET terminal_session_id = ?, session_start_awaited_terminal_id = NULL, lost_idle_terminal_session_id = NULL, last_evidence_at = NULL, last_tool_call_at = NULL, last_tool_call_session_id = NULL, updated_at = ? WHERE thread_id = ?`,
    )
    .run(args.terminalSessionId, Date.now(), args.threadId);
}

export function clearNativeTerminalThreadEvidence(
  db: DbConnection,
  threadId: string,
): void {
  db.$client
    .prepare(
      `UPDATE fork_native_terminal_threads SET last_evidence_at = NULL, last_tool_call_at = NULL, last_tool_call_session_id = NULL WHERE thread_id = ?`,
    )
    .run(threadId);
}

export type StampNativeTerminalActivityResult =
  | { updated: false }
  | { updated: true; previousLastEvidenceAt: number | null };

export function stampNativeTerminalThreadActivity(
  db: DbConnection,
  args: { at: number; terminalSessionId: string; threadId: string },
): StampNativeTerminalActivityResult {
  return db.$client.transaction((): StampNativeTerminalActivityResult => {
    const record = db.$client
      .prepare(
        `SELECT last_evidence_at AS lastEvidenceAt
         FROM fork_native_terminal_threads
         WHERE thread_id = ? AND terminal_session_id = ?`,
      )
      .get(args.threadId, args.terminalSessionId) as
      | { lastEvidenceAt: number | null }
      | undefined;
    if (record === undefined) return { updated: false };
    const result = db.$client
      .prepare(
        `UPDATE fork_native_terminal_threads
         SET last_evidence_at = ?, last_evidence_kind = 'holder-report', session_start_awaited_terminal_id = NULL
         WHERE thread_id = ? AND terminal_session_id = ?`,
      )
      .run(args.at, args.threadId, args.terminalSessionId);
    if (result.changes !== 1) return { updated: false };
    return { updated: true, previousLastEvidenceAt: record.lastEvidenceAt };
  })();
}

export function stampNativeTerminalTranscriptEvidence(
  db: DbConnection,
  args: { at: number; nativeSessionId: string; threadId: string },
): void {
  db.$client
    .prepare(
      "UPDATE fork_native_terminal_threads SET last_evidence_at = ?, last_evidence_kind = 'transcript', updated_at = ? WHERE thread_id = ? AND native_session_id = ?",
    )
    .run(args.at, args.at, args.threadId, args.nativeSessionId);
}

export function clearNativeTerminalThreadActivityEvidence(
  db: DbConnection,
  args: { at: number; terminalSessionId: string; threadId: string },
): { cleared: boolean } {
  const result = db.$client
    .prepare(
      `UPDATE fork_native_terminal_threads
       SET last_evidence_at = NULL
       WHERE thread_id = ? AND terminal_session_id = ?
         AND last_evidence_at IS NOT NULL AND last_evidence_at <= ?`,
    )
    .run(args.threadId, args.terminalSessionId, args.at);
  return { cleared: result.changes === 1 };
}

export type StampNativeTerminalToolCallResult =
  | { updated: false }
  | { updated: true; previousLastToolCallAt: number | null };

export function stampNativeTerminalThreadToolCall(
  db: DbConnection,
  args: { at: number; terminalSessionId: string; threadId: string },
): StampNativeTerminalToolCallResult {
  return db.$client.transaction((): StampNativeTerminalToolCallResult => {
    const record = db.$client
      .prepare(
        `SELECT last_tool_call_at AS lastToolCallAt
         FROM fork_native_terminal_threads
         WHERE thread_id = ? AND terminal_session_id = ?
           AND native_session_id IS NOT NULL`,
      )
      .get(args.threadId, args.terminalSessionId) as
      | { lastToolCallAt: number | null }
      | undefined;
    if (record === undefined) return { updated: false };
    const result = db.$client
      .prepare(
        `UPDATE fork_native_terminal_threads
         SET last_tool_call_at = ?, last_tool_call_session_id = native_session_id, session_start_awaited_terminal_id = NULL
         WHERE thread_id = ? AND terminal_session_id = ?
           AND native_session_id IS NOT NULL`,
      )
      .run(args.at, args.threadId, args.terminalSessionId);
    if (result.changes !== 1) return { updated: false };
    return { updated: true, previousLastToolCallAt: record.lastToolCallAt };
  })();
}

export interface NativeTerminalThreadLaunchInput {
  initialPrompt: string | null;
  initialImages: string[];
}

function parseStoredInitialImages(stored: string): string[] {
  const parsed: unknown = JSON.parse(stored);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
}

export function consumeNativeTerminalThreadLaunchInput(
  db: DbConnection,
  threadId: string,
): NativeTerminalThreadLaunchInput {
  return db.$client.transaction(() => {
    const row = db.$client
      .prepare(
        `SELECT initial_prompt AS initialPrompt, initial_images AS initialImages
         FROM fork_native_terminal_threads WHERE thread_id = ?`,
      )
      .get(threadId) as
      | { initialPrompt: string | null; initialImages: string | null }
      | undefined;
    if (
      row === undefined ||
      (row.initialPrompt === null && row.initialImages === null)
    ) {
      return { initialPrompt: null, initialImages: [] };
    }
    db.$client
      .prepare(
        `UPDATE fork_native_terminal_threads
         SET initial_prompt = NULL, initial_images = NULL, updated_at = ? WHERE thread_id = ?`,
      )
      .run(Date.now(), threadId);
    return {
      initialPrompt: row.initialPrompt,
      initialImages:
        row.initialImages === null
          ? []
          : parseStoredInitialImages(row.initialImages),
    };
  })();
}

export type RecordNativeSessionIdResult =
  | { kind: "recorded" }
  | { kind: "unchanged" }
  | { kind: "claimed-by-other-thread"; threadId: string }
  | { kind: "already-bound"; nativeSessionId: string };

export function recordNativeTerminalThreadSessionId(
  db: DbConnection,
  args: { threadId: string; nativeSessionId: string },
): RecordNativeSessionIdResult {
  return db.$client.transaction((): RecordNativeSessionIdResult => {
    const current = getNativeTerminalThread(db, args.threadId);
    if (current === null) {
      throw new Error(
        `Thread ${args.threadId} is not a native terminal thread`,
      );
    }
    if (current.nativeSessionId === args.nativeSessionId) {
      return { kind: "unchanged" };
    }
    if (current.nativeSessionId !== null) {
      return {
        kind: "already-bound",
        nativeSessionId: current.nativeSessionId,
      };
    }
    const owner = db.$client
      .prepare(
        `SELECT thread_id AS threadId FROM fork_native_terminal_threads
         WHERE provider_id = ? AND native_session_id = ?`,
      )
      .get(current.providerId, args.nativeSessionId) as
      | { threadId: string }
      | undefined;
    if (owner !== undefined) {
      return { kind: "claimed-by-other-thread", threadId: owner.threadId };
    }
    db.$client
      .prepare(
        `UPDATE fork_native_terminal_threads SET native_session_id = ?, session_start_awaited_terminal_id = NULL, updated_at = ? WHERE thread_id = ?`,
      )
      .run(args.nativeSessionId, Date.now(), args.threadId);
    return { kind: "recorded" };
  })();
}

export type RebindNativeSessionIdResult =
  | { kind: "rebound" }
  | { kind: "stale"; nativeSessionId: string | null }
  | { kind: "claimed-by-other-thread"; threadId: string };

export function rebindNativeTerminalThreadSessionId(
  db: DbConnection,
  args: {
    nativeSessionId: string;
    replacesNativeSessionId: string;
    threadId: string;
  },
): RebindNativeSessionIdResult {
  return db.$client.transaction((): RebindNativeSessionIdResult => {
    const current = getNativeTerminalThread(db, args.threadId);
    if (current === null) {
      throw new Error(
        `Thread ${args.threadId} is not a native terminal thread`,
      );
    }
    if (current.nativeSessionId !== args.replacesNativeSessionId) {
      return { kind: "stale", nativeSessionId: current.nativeSessionId };
    }
    const owner = db.$client
      .prepare(
        `SELECT thread_id AS threadId FROM fork_native_terminal_threads
         WHERE provider_id = ? AND native_session_id = ? AND thread_id != ?`,
      )
      .get(current.providerId, args.nativeSessionId, args.threadId) as
      | { threadId: string }
      | undefined;
    if (owner !== undefined) {
      return { kind: "claimed-by-other-thread", threadId: owner.threadId };
    }
    const result = db.$client
      .prepare(
        `UPDATE fork_native_terminal_threads SET native_session_id = ?, session_start_awaited_terminal_id = NULL, updated_at = ?
         WHERE thread_id = ? AND native_session_id = ?`,
      )
      .run(
        args.nativeSessionId,
        Date.now(),
        args.threadId,
        args.replacesNativeSessionId,
      );
    return result.changes === 1
      ? { kind: "rebound" }
      : { kind: "stale", nativeSessionId: null };
  })();
}

export interface NativeTerminalToolCredentialRecord {
  threadId: string;
  terminalSessionId: string;
  credentialHash: string;
}

export function setNativeTerminalToolCredential(
  db: DbConnection,
  args: NativeTerminalToolCredentialRecord,
): void {
  db.$client
    .prepare(
      `INSERT INTO fork_native_terminal_tool_credentials
         (thread_id, terminal_session_id, credential_hash, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         terminal_session_id = excluded.terminal_session_id,
         credential_hash = excluded.credential_hash,
         created_at = excluded.created_at`,
    )
    .run(
      args.threadId,
      args.terminalSessionId,
      args.credentialHash,
      Date.now(),
    );
}

export function getNativeTerminalToolCredential(
  db: DbConnection,
  threadId: string,
): NativeTerminalToolCredentialRecord | null {
  const row = db.$client
    .prepare(
      `SELECT thread_id AS threadId, terminal_session_id AS terminalSessionId,
         credential_hash AS credentialHash
       FROM fork_native_terminal_tool_credentials WHERE thread_id = ?`,
    )
    .get(threadId) as NativeTerminalToolCredentialRecord | undefined;
  return row ?? null;
}

export function deleteNativeTerminalToolCredential(
  db: DbConnection,
  threadId: string,
): void {
  db.$client
    .prepare(
      `DELETE FROM fork_native_terminal_tool_credentials WHERE thread_id = ?`,
    )
    .run(threadId);
}

export function awaitNativeTerminalSessionStart(
  db: DbConnection,
  args: { terminalSessionId: string; threadId: string },
): void {
  db.$client
    .prepare(
      `UPDATE fork_native_terminal_threads
       SET session_start_awaited_terminal_id = ?
       WHERE thread_id = ? AND terminal_session_id = ?`,
    )
    .run(args.terminalSessionId, args.threadId, args.terminalSessionId);
}

export function settleNativeTerminalSessionStart(
  db: DbConnection,
  args: { threadId: string },
): { settled: boolean } {
  const result = db.$client
    .prepare(
      `UPDATE fork_native_terminal_threads
       SET session_start_awaited_terminal_id = NULL
       WHERE thread_id = ? AND session_start_awaited_terminal_id IS NOT NULL
         AND session_start_awaited_terminal_id = terminal_session_id`,
    )
    .run(args.threadId);
  return { settled: result.changes === 1 };
}
