import type { QueryPlanAllowlistEntry } from "./query-plan-guard.js";

const EVENTS = "packages/db/src/data/events.ts";
const QUEUED = "packages/db/src/data/queued-thread-messages.ts";
const THREADS = "packages/db/src/data/threads.ts";
const TERMINALS = "packages/db/src/data/terminal-sessions.ts";

function acceptedEventsIndex(
  caller: string,
  reason: string,
): QueryPlanAllowlistEntry {
  return { rule: "weaker-index", table: "events", caller, reason };
}

function boundedCorrelatedEvents(
  caller: string,
  reason: string,
): QueryPlanAllowlistEntry {
  return { rule: "correlated-subquery", table: "events", caller, reason };
}

export const QUERY_PLAN_ALLOWLIST: readonly QueryPlanAllowlistEntry[] = [
  acceptedEventsIndex(
    `${EVENTS}#isStoredTurnMainRunIdle`,
    "turn/mainRun/updated is rare per thread; measured 0.013 ms vs 0.012 ms",
  ),
  acceptedEventsIndex(
    `${EVENTS}#getStoredTurnRequestEventForTurn`,
    "turn/input/accepted is one per turn; measured 0.04 ms vs 0.01 ms",
  ),
  acceptedEventsIndex(
    "packages/db/src/data/fork-adopted-open-items.ts#listUncompletedTurnItemRows",
    "The thread/type/sequence index preserves started-item order; the turn/type/item index places item_id before sequence and cannot satisfy ORDER BY without sorting",
  ),
  acceptedEventsIndex(
    "apps/server/src/internal/archived-credential-revocation.ts#isArchivedCredentialRevocation",
    "Runs once per failed turn completion of an archived thread; provider/error rows are a handful per turn, and the turn/type/item index places item_id before sequence so it cannot satisfy ORDER BY sequence DESC without sorting",
  ),
  acceptedEventsIndex(
    `${EVENTS}#getLatestStoredTurnProviderError`,
    "Runs once per failed turn completion of an archived thread; provider/error rows are a handful per turn, and the turn/type/item index places item_id before sequence so it cannot satisfy ORDER BY sequence DESC without sorting",
  ),
  acceptedEventsIndex(
    `${EVENTS}#getLatestStoredTurnSystemOperationData`,
    "system/operation events are rare per thread",
  ),
  acceptedEventsIndex(
    `${EVENTS}#wouldRemoveSharedProviderSessionClaim`,
    "the partial thread/identity index holds one row per provider session",
  ),
  boundedCorrelatedEvents(
    `${EVENTS}#queryBatch`,
    "ORDER BY sequence DESC LIMIT 1 reads one index entry per requested thread",
  ),
  boundedCorrelatedEvents(
    `${EVENTS}#listLatestThreadStateEventRowsByScope`,
    "Each correlated lookup seeks the newest matching state event for one requested thread using the thread/type/sequence index",
  ),
  boundedCorrelatedEvents(
    `${EVENTS}#listOpenTurnInputAcceptedRowsByScope`,
    "Each correlated lookup is bounded to accepted inputs for one requested open turn and uses the thread/turn/type index",
  ),
  boundedCorrelatedEvents(
    "packages/db/src/data/thread-spend.ts#listSpendBackfillThreads",
    "The correlated latest-event lookups are bounded to candidate threads selected for spend backfill",
  ),
  {
    rule: "full-scan",
    table: "events",
    caller: "packages/db/src/data/thread-spend.ts#listSpendBackfillThreads",
    reason:
      "One-time legacy token-usage backfill discovers candidate threads by scanning the existing covering event index; the current schema has no type-leading token-usage index",
  },
  {
    rule: "weaker-index",
    table: "events",
    caller: `${EVENTS}#listItemEventSpansByItems`,
    reason:
      "The query aggregates matching item lifecycle events across turns, so turn_id is not an equality predicate; the three-term item/type lookup is the usable scoped index",
  },
  {
    rule: "automatic-index",
    table: "fork_thread_spend_daily",
    caller: "packages/db/src/data/thread-spend.ts#getSpendCoverage",
    reason:
      "The runtime-created daily rollup table has an explicit thread_id index for the correlated coverage lookup",
  },
  {
    rule: "weaker-index",
    table: "terminal_sessions",
    caller: `${TERMINALS}#listTerminalSessions`,
    reason:
      "Thread, environment, and daemon-session scopes use their leading equality indexes; the status index cannot satisfy the visible-status OR and expiry subqueries",
  },
  boundedCorrelatedEvents(
    `${EVENTS}#listThreadIdsWithLatestHostDaemonRestartInterruption`,
    "MAX(sequence) on the unique thread/sequence index reads one entry, once per thread",
  ),
  boundedCorrelatedEvents(
    `${QUEUED}#isThreadQueueAutoSendPaused`,
    "Runs per manual stop; the later-request EXISTS seeks the first request after the stop and the NOT EXISTS ends at the first later turn start; check:query-costs measures it",
  ),
  boundedCorrelatedEvents(
    `${QUEUED}#isQueuedMessageAutoSendPaused`,
    "Same manual-stop pause check as isThreadQueueAutoSendPaused with the row's creation time compared to the stop; runs per claimed row",
  ),
  boundedCorrelatedEvents(
    `${QUEUED}#listIdleThreadsWithQueuedMessages`,
    "Same manual-stop pause check as isThreadQueueAutoSendPaused, per idle thread with queued messages",
  ),
  boundedCorrelatedEvents(
    `${QUEUED}#deleteQueuedRetriesForThreadEventSuffixInTransaction`,
    "Runs per queued retry of the thread; the search is confined to the deleted suffix's sequence range",
  ),
  boundedCorrelatedEvents(
    `${EVENTS}#findLatestUnresolvedClientTurnRequestIdAfterSequence`,
    "Outer rows are requests after the last completed turn, and each search starts at its request's sequence; check:query-costs measures it",
  ),
  boundedCorrelatedEvents(
    `${EVENTS}#getStoredConversationOutlineProjectionState`,
    "LIMIT 1: the root-request search runs only for nested turns, and the first nested turn with a matching root ends the query; check:query-costs measures it",
  ),
  boundedCorrelatedEvents(
    `${THREADS}#listTurnStartDeadlineCandidates`,
    "Turn-start deadline sweep over active threads; reads each thread's turn/completed rows once per sweep, linear in turns",
  ),
  boundedCorrelatedEvents(
    `${THREADS}#isThreadAwaitingTurnStartPastDeadline`,
    "Rechecks one deadline candidate; reads its turn/completed rows once, linear in turns",
  ),
  {
    rule: "full-scan",
    table: "prompt_history_entries",
    caller: "packages/db/src/data/prompt-history.ts#listPromptHistoryPage",
    reason: "Keyset page that walks the created_at index and stops at LIMIT",
  },
  {
    rule: "full-scan",
    table: "terminal_sessions",
    caller: "packages/db/src/data/terminal-sessions.ts#listTerminalSessions",
    reason:
      "The unfiltered unscoped listing runs only in tests; production's unscoped caller filters by visible status through the status index",
  },
  {
    rule: "correlated-subquery",
    table: "thread_search_segments",
    caller: `${THREADS}#listThreadSearchMatchRows`,
    reason:
      "Thread search walks threads in result order and stops once the page and 101 counted matches are found; each probe stops at the thread's first matching segment, and a query whose rarest token matches at most 1,000 segments walks only those segments' threads; check:query-costs measures it",
  },
  {
    rule: "nested-loop",
    table: "thread_search_segments",
    caller: `${THREADS}#listThreadSearchMatchRows`,
    reason:
      "query_tokens holds one row per distinct search token, so each segment probe scans only those few rows",
  },
  boundedCorrelatedEvents(
    "packages/db/src/fork-restore-native-drafts.ts#restoreNativeThreadDraftsToDraftsQueue",
    "Runs once per upgrade for each native draft that has no queued rows or project defaults; each correlated lookup seeks one sibling thread's newest turn request through the thread/type/sequence index",
  ),
  boundedCorrelatedEvents(
    "packages/db/src/fork-restore-native-drafts.ts#withSiblingExecution",
    "Runs once per upgrade for each native draft that has no queued rows or project defaults; each correlated lookup seeks one sibling thread's newest turn request through the thread/type/sequence index",
  ),
];
