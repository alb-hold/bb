import { sql } from "drizzle-orm";
import type { DbQueryConnection } from "../connection.js";

const FIVE_HOUR_MINUTES = 300;
const SEVEN_DAY_MINUTES = 10_080;
const FIVE_HOUR_MS = FIVE_HOUR_MINUTES * 60 * 1_000;
const SEVEN_DAY_MS = SEVEN_DAY_MINUTES * 60 * 1_000;
const LOCAL_USAGE_MEMO_BUCKET_MS = 10_000;
const LOCAL_USAGE_MEMO_MAX_ENTRIES = 128;

const USAGE_EVENT_TYPES = [
  "thread/tokenUsage/updated",
  "thread/contextWindowUsage/updated",
  "turn/completed",
] as const;

export interface LocalProviderUsageWindowSummary {
  label: string;
  windowMinutes: number;
  tokens: number;
  turns: number;
}

export interface LocalProviderUsageSummary {
  hasThreads: boolean;
  estimated: boolean;
  lastActivityAt: number | null;
  windows: LocalProviderUsageWindowSummary[];
}

interface StoredUsageEventRow {
  type: string;
  sequence: number;
  createdAt: number;
  providerThreadId: string | null;
  data: string;
}

interface LocalUsageMemoState {
  providerIdsKey: string | null;
  providerIds: string[];
  summaries: Map<string, { stamp: string; summary: LocalProviderUsageSummary }>;
}

const localUsageMemos = new WeakMap<object, LocalUsageMemoState>();

function getMemoState(db: DbQueryConnection): LocalUsageMemoState {
  let state = localUsageMemos.get(db);
  if (!state) {
    state = {
      providerIdsKey: null,
      providerIds: [],
      summaries: new Map(),
    };
    localUsageMemos.set(db, state);
  }
  return state;
}

function readDbMutationStamp(
  db: DbQueryConnection,
  explicitNow: number | undefined,
  resolvedNow: number,
): string | null {
  if (!("$client" in db) || db.$client.inTransaction) {
    return null;
  }
  const dataVersion: unknown = db.$client.pragma("data_version", {
    simple: true,
  });
  if (typeof dataVersion !== "number") {
    return null;
  }
  const changesRow = db.get<{ changes: number }>(
    sql`SELECT total_changes() AS changes`,
  );
  if (!changesRow) {
    return null;
  }
  const timeKey =
    explicitNow === undefined
      ? `b:${Math.floor(resolvedNow / LOCAL_USAGE_MEMO_BUCKET_MS)}`
      : `t:${explicitNow}`;
  return `${dataVersion}:${changesRow.changes}:${timeKey}`;
}

export function listRecentLocalUsageProviderIds(
  db: DbQueryConnection,
  args: { now?: number } = {},
): string[] {
  const now = args.now ?? Date.now();
  const stamp = readDbMutationStamp(db, args.now, now);
  if (stamp !== null) {
    const memo = getMemoState(db);
    if (memo.providerIdsKey === stamp) {
      return [...memo.providerIds];
    }
  }

  const cutoff7d = now - SEVEN_DAY_MS;
  const providerIds = db
    .all<{ providerId: string }>(
      sql`SELECT DISTINCT t.provider_id AS providerId
          FROM projects p
          CROSS JOIN threads t ON t.project_id = p.id AND t.updated_at >= ${cutoff7d}`,
    )
    .map((row) => row.providerId);

  if (stamp !== null) {
    const memo = getMemoState(db);
    memo.providerIdsKey = stamp;
    memo.providerIds = providerIds;
  }
  return [...providerIds];
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readTokenUsageEvent(data: Record<string, unknown>): {
  lastTotalTokens: number;
  cumulativeTotalTokens: number | null;
} | null {
  const tokenUsage = data["tokenUsage"];
  if (typeof tokenUsage !== "object" || tokenUsage === null) return null;
  const record = tokenUsage as Record<string, unknown>;
  const last = record["last"];
  const total = record["total"];
  const lastTokens =
    typeof last === "object" && last !== null
      ? asNonNegativeInt((last as Record<string, unknown>)["totalTokens"])
      : null;
  const totalTokens =
    typeof total === "object" && total !== null
      ? asNonNegativeInt((total as Record<string, unknown>)["totalTokens"])
      : null;
  if (lastTokens === null && totalTokens === null) return null;
  return {
    lastTotalTokens: lastTokens ?? 0,
    cumulativeTotalTokens: totalTokens,
  };
}

function readContextWindowUsedTokens(
  data: Record<string, unknown>,
): number | null {
  const usage = data["contextWindowUsage"];
  if (typeof usage !== "object" || usage === null) return null;
  return asNonNegativeInt((usage as Record<string, unknown>)["usedTokens"]);
}

function findFirstRecentUsageSequence(
  db: DbQueryConnection,
  threadId: string,
  cutoff7d: number,
): number | null {
  let firstSequence: number | null = null;
  for (const eventType of USAGE_EVENT_TYPES) {
    const latest = db.get<{ sequence: number; createdAt: number }>(
      sql`SELECT sequence, created_at AS createdAt
          FROM events
          WHERE thread_id = ${threadId}
            AND type = ${eventType}
            AND item_kind IS NULL
          ORDER BY sequence DESC
          LIMIT 1`,
    );
    if (!latest || latest.createdAt < cutoff7d) {
      continue;
    }
    const earliest = db.get<{ minSequence: number | null }>(
      sql`SELECT MIN(sequence) AS minSequence
          FROM events
          WHERE thread_id = ${threadId}
            AND type = ${eventType}
            AND item_kind IS NULL
            AND created_at >= ${cutoff7d}`,
    );
    const candidate = earliest?.minSequence ?? null;
    if (
      candidate !== null &&
      (firstSequence === null || candidate < firstSequence)
    ) {
      firstSequence = candidate;
    }
  }
  return firstSequence;
}

function seedPreBoundaryUsageBaselines(
  db: DbQueryConnection,
  threadId: string,
  boundarySequence: number,
  prevTokenTotals: Map<string, number>,
  prevContextUsed: Map<string, number>,
): void {
  if (boundarySequence <= 0) {
    return;
  }

  const tokenBaselines = db.all<{ sessionKey: string; totalTokens: number }>(
    sql`SELECT sessionKey, totalTokens
        FROM (
          SELECT COALESCE(
                   provider_thread_id,
                   CASE
                     WHEN json_valid(data) AND json_type(data, '$.providerThreadId') = 'text'
                       THEN json_extract(data, '$.providerThreadId')
                     ELSE ''
                   END
                 ) AS sessionKey,
                 CAST(json_extract(data, '$.tokenUsage.total.totalTokens') AS INTEGER) AS totalTokens,
                 ROW_NUMBER() OVER (
                   PARTITION BY COALESCE(
                     provider_thread_id,
                     CASE
                       WHEN json_valid(data) AND json_type(data, '$.providerThreadId') = 'text'
                         THEN json_extract(data, '$.providerThreadId')
                       ELSE ''
                     END
                   )
                   ORDER BY sequence DESC
                 ) AS rn
          FROM events
          WHERE thread_id = ${threadId}
            AND type = 'thread/tokenUsage/updated'
            AND item_kind IS NULL
            AND sequence <= ${boundarySequence}
            AND json_valid(data)
            AND json_type(data, '$.tokenUsage.total.totalTokens') IN ('integer', 'real')
            AND json_extract(data, '$.tokenUsage.total.totalTokens') >= 0
        )
        WHERE rn = 1`,
  );
  for (const row of tokenBaselines) {
    prevTokenTotals.set(row.sessionKey, row.totalTokens);
  }

  const contextBaselines = db.all<{ sessionKey: string; usedTokens: number }>(
    sql`SELECT sessionKey, usedTokens
        FROM (
          SELECT COALESCE(
                   provider_thread_id,
                   CASE
                     WHEN json_valid(data) AND json_type(data, '$.providerThreadId') = 'text'
                       THEN json_extract(data, '$.providerThreadId')
                     ELSE ''
                   END
                 ) AS sessionKey,
                 CAST(json_extract(data, '$.contextWindowUsage.usedTokens') AS INTEGER) AS usedTokens,
                 ROW_NUMBER() OVER (
                   PARTITION BY COALESCE(
                     provider_thread_id,
                     CASE
                       WHEN json_valid(data) AND json_type(data, '$.providerThreadId') = 'text'
                         THEN json_extract(data, '$.providerThreadId')
                       ELSE ''
                     END
                   )
                   ORDER BY sequence DESC
                 ) AS rn
          FROM events
          WHERE thread_id = ${threadId}
            AND type = 'thread/contextWindowUsage/updated'
            AND item_kind IS NULL
            AND sequence <= ${boundarySequence}
            AND json_valid(data)
            AND json_type(data, '$.contextWindowUsage.usedTokens') IN ('integer', 'real')
            AND json_extract(data, '$.contextWindowUsage.usedTokens') >= 0
        )
        WHERE rn = 1`,
  );
  for (const row of contextBaselines) {
    prevContextUsed.set(row.sessionKey, row.usedTokens);
  }
}

export function summarizeLocalProviderUsage(
  db: DbQueryConnection,
  args: { providerId: string; now?: number },
): LocalProviderUsageSummary {
  const now = args.now ?? Date.now();
  const stamp = readDbMutationStamp(db, args.now, now);
  if (stamp !== null) {
    const cached = getMemoState(db).summaries.get(args.providerId);
    if (cached?.stamp === stamp) {
      return {
        ...cached.summary,
        windows: cached.summary.windows.map((window) => ({ ...window })),
      };
    }
  }

  const cutoff5h = now - FIVE_HOUR_MS;
  const cutoff7d = now - SEVEN_DAY_MS;

  const threadRows = db.all<{ id: string }>(
    sql`SELECT t.id AS id
        FROM projects p
        CROSS JOIN threads t ON t.project_id = p.id AND t.updated_at >= ${cutoff7d}
        WHERE t.provider_id = ${args.providerId}`,
  );

  let tokens5h = 0;
  let tokens7d = 0;
  let turns5h = 0;
  let turns7d = 0;
  let lastActivityAt: number | null = null;
  let usedContextWindowFallback = false;

  const noteActivity = (timestamp: number) => {
    if (timestamp >= cutoff7d) {
      lastActivityAt =
        lastActivityAt === null ? timestamp : Math.max(lastActivityAt, timestamp);
    }
  };

  for (const { id: threadId } of threadRows) {
    const firstRecentSequence = findFirstRecentUsageSequence(
      db,
      threadId,
      cutoff7d,
    );
    if (firstRecentSequence === null) {
      continue;
    }

    const boundaryRow = db.get<{ boundarySequence: number }>(
      sql`SELECT COALESCE(MAX(sequence), 0) AS boundarySequence
          FROM events
          WHERE thread_id = ${threadId}
            AND type = 'turn/completed'
            AND item_kind IS NULL
            AND sequence < ${firstRecentSequence}`,
    );
    const boundarySequence = boundaryRow?.boundarySequence ?? 0;

    const prevTokenTotals = new Map<string, number>();
    const prevContextUsed = new Map<string, number>();
    seedPreBoundaryUsageBaselines(
      db,
      threadId,
      boundarySequence,
      prevTokenTotals,
      prevContextUsed,
    );

    const events: StoredUsageEventRow[] = [];
    for (const eventType of USAGE_EVENT_TYPES) {
      const rows = db.all<StoredUsageEventRow>(
        sql`SELECT type,
                   sequence,
                   created_at AS createdAt,
                   provider_thread_id AS providerThreadId,
                   data
            FROM events
            WHERE thread_id = ${threadId}
              AND type = ${eventType}
              AND item_kind IS NULL
              AND sequence > ${boundarySequence}
            ORDER BY sequence ASC`,
      );
      events.push(...rows);
    }
    events.sort((a, b) => a.sequence - b.sequence);

    let threadTokens5h = 0;
    let threadTokens7d = 0;
    let threadTurns5h = 0;
    let threadTurns7d = 0;

    const segments: StoredUsageEventRow[][] = [];
    let currentSegment: StoredUsageEventRow[] = [];
    for (const event of events) {
      currentSegment.push(event);
      if (event.type === "turn/completed") {
        segments.push(currentSegment);
        currentSegment = [];
      }
    }
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
    }

    for (const segment of segments) {
      const segmentHasTokenUsage = segment.some(
        (event) => event.type === "thread/tokenUsage/updated",
      );

      for (const event of segment) {
        if (event.type === "turn/completed") {
          if (event.createdAt >= cutoff7d) {
            threadTurns7d += 1;
            noteActivity(event.createdAt);
          }
          if (event.createdAt >= cutoff5h) {
            threadTurns5h += 1;
          }
          continue;
        }

        const data = parseJsonObject(event.data);
        if (data === null) continue;
        const sessionKey =
          event.providerThreadId ??
          (typeof data["providerThreadId"] === "string"
            ? data["providerThreadId"]
            : "");

        if (event.type === "thread/tokenUsage/updated") {
          const parsed = readTokenUsageEvent(data);
          if (parsed === null) continue;
          const prevTotal = prevTokenTotals.get(sessionKey) ?? 0;
          const isRepeat =
            parsed.cumulativeTotalTokens !== null &&
            parsed.cumulativeTotalTokens > 0 &&
            parsed.cumulativeTotalTokens === prevTotal;
          if (parsed.cumulativeTotalTokens !== null) {
            prevTokenTotals.set(sessionKey, parsed.cumulativeTotalTokens);
          }
          if (isRepeat || parsed.lastTotalTokens <= 0) continue;
          if (event.createdAt >= cutoff7d) {
            threadTokens7d += parsed.lastTotalTokens;
            noteActivity(event.createdAt);
          }
          if (event.createdAt >= cutoff5h) {
            threadTokens5h += parsed.lastTotalTokens;
          }
        } else if (event.type === "thread/contextWindowUsage/updated") {
          const usedTokens = readContextWindowUsedTokens(data);
          if (usedTokens === null) continue;
          const prevUsed = prevContextUsed.get(sessionKey);
          const delta =
            prevUsed === undefined
              ? usedTokens
              : usedTokens > prevUsed
                ? usedTokens - prevUsed
                : usedTokens < prevUsed
                  ? usedTokens
                  : 0;
          prevContextUsed.set(sessionKey, usedTokens);
          if (segmentHasTokenUsage || delta <= 0) continue;
          if (event.createdAt >= cutoff7d) {
            usedContextWindowFallback = true;
            threadTokens7d += delta;
            noteActivity(event.createdAt);
          }
          if (event.createdAt >= cutoff5h) {
            threadTokens5h += delta;
          }
        }
      }
    }

    tokens5h += threadTokens5h;
    tokens7d += threadTokens7d;
    turns5h += threadTurns5h > 0 ? threadTurns5h : threadTokens5h > 0 ? 1 : 0;
    turns7d += threadTurns7d > 0 ? threadTurns7d : threadTokens7d > 0 ? 1 : 0;
  }

  const summary: LocalProviderUsageSummary = {
    hasThreads: threadRows.length > 0,
    estimated: usedContextWindowFallback,
    lastActivityAt,
    windows: [
      {
        label: "5 hour",
        windowMinutes: FIVE_HOUR_MINUTES,
        tokens: tokens5h,
        turns: turns5h,
      },
      {
        label: "7 day",
        windowMinutes: SEVEN_DAY_MINUTES,
        tokens: tokens7d,
        turns: turns7d,
      },
    ],
  };

  if (stamp !== null) {
    const memo = getMemoState(db);
    if (
      !memo.summaries.has(args.providerId) &&
      memo.summaries.size >= LOCAL_USAGE_MEMO_MAX_ENTRIES
    ) {
      const oldest = memo.summaries.keys().next().value;
      if (oldest !== undefined) {
        memo.summaries.delete(oldest);
      }
    }
    memo.summaries.set(args.providerId, {
      stamp,
      summary: {
        ...summary,
        windows: summary.windows.map((window) => ({ ...window })),
      },
    });
  }

  return summary;
}
