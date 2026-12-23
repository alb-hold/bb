import { and, eq, placeholder, sql } from "drizzle-orm";
import { prepareCachedQuery, type DbQueryConnection } from "../connection.js";
import { threadPruningWork } from "../schema.js";
import type { ThreadPruningPolicy } from "./thread-pruning.js";

export const THREAD_PRUNING_PENDING_POLICY = "pending";

function pendingWorkQuery(db: DbQueryConnection) {
  return db
    .insert(threadPruningWork)
    .values({
      policy: THREAD_PRUNING_PENDING_POLICY,
      threadId: placeholder("threadId"),
    })
    .onConflictDoNothing()
    .prepare();
}

function policyWorkQuery(db: DbQueryConnection) {
  return db
    .insert(threadPruningWork)
    .values({ policy: placeholder("policy"), threadId: placeholder("threadId") })
    .onConflictDoUpdate({
      target: [threadPruningWork.policy, threadPruningWork.threadId],
      set: { revision: sql`${threadPruningWork.revision} + 1` },
    })
    .prepare();
}

export function markThreadPruningWork(
  db: DbQueryConnection,
  threadIds: Iterable<string>,
): void {
  for (const threadId of new Set(threadIds)) {
    prepareCachedQuery(db, pendingWorkQuery).run({ threadId });
  }
}

export function markThreadPruningPolicyWork(
  db: DbQueryConnection,
  threadIds: Iterable<string>,
  policy: ThreadPruningPolicy,
): void {
  for (const threadId of new Set(threadIds)) {
    prepareCachedQuery(db, policyWorkQuery).run({ policy, threadId });
  }
}

const EVERY_THREAD_PRUNING_POLICY: Record<ThreadPruningPolicy, true> = {
  "rate-limits": true,
  usage: true,
  "turn-diffs": true,
  "resolved-items": true,
  "provider-env-values": true,
};

export function markEveryThreadPruningPolicyWork(
  db: DbQueryConnection,
  threadIds: Iterable<string>,
): void {
  const policies = Object.keys(EVERY_THREAD_PRUNING_POLICY);
  for (const threadId of new Set(threadIds)) {
    db.run(sql`INSERT INTO thread_pruning_work (policy, thread_id)
      VALUES ${sql.join(
        policies.map((policy) => sql`(${policy}, ${threadId})`),
        sql`, `,
      )}
      ON CONFLICT (policy, thread_id) DO UPDATE SET revision = revision + 1`);
  }
}

export function drainPendingThreadPruningWork(
  db: DbQueryConnection,
  threadId?: string,
): void {
  const pending = db
    .select({ threadId: threadPruningWork.threadId })
    .from(threadPruningWork)
    .where(
      and(
        eq(threadPruningWork.policy, THREAD_PRUNING_PENDING_POLICY),
        threadId === undefined
          ? undefined
          : eq(threadPruningWork.threadId, threadId),
      ),
    )
    .orderBy(threadPruningWork.threadId)
    .limit(32)
    .all();
  for (const { threadId } of pending) {
    markEveryThreadPruningPolicyWork(db, [threadId]);
    db.run(sql`DELETE FROM thread_pruning_work
      WHERE policy = ${THREAD_PRUNING_PENDING_POLICY} AND thread_id = ${threadId}`);
  }
}
