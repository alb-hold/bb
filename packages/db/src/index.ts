export { afterCommit, createConnection } from "./connection.js";
export type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
  QueryPlanExecutionObserver,
  SlowDbQueryLogger,
  SlowDbQueryLogFields,
  ThreadListClientKind,
  ThreadListRequestShape,
} from "./connection.js";
export {
  createQueryPlanAuditor,
  openQueryPlanAuditDatabase,
} from "./query-plan-guard.js";
export type {
  QueryPlanAuditor,
  QueryPlanFindingReport,
} from "./query-plan-guard.js";
export { startWalCheckpointer } from "./wal-checkpointer.js";
export type {
  WalCheckpointer,
  WalCheckpointLogger,
} from "./wal-checkpointer.js";

export * from "./schema.js";
export {
  createAccessCredentialId,
  createQueuedThreadMessageId,
  createEventId,
  createHostId,
  createThreadProvisioningId,
} from "./ids.js";

export { countAppliedMigrations, migrate } from "./migrate.js";
export {
  deleteNativeParentNotices,
  getNativeParentNoticeDeliveredAt,
  insertNativeParentNotice,
  listNativeParentNotices,
  listParentsWithNativeParentNotices,
  markNativeParentNoticesBlocked,
  recordNativeParentNoticeDelivery,
  type NativeParentNoticeRow,
} from "./fork-native-parent-notices.js";
export {
  getThreadSpawner,
  recordThreadSpawner,
} from "./fork-thread-spawners.js";
export {
  clearThreadRowState,
  getThreadRowProgressOutputSeqs,
  getThreadRowProgressSourceTerminalId,
  getThreadRowState,
  listThreadRowStatesByScope,
  putThreadRowState,
  raiseThreadRowProgressOutputSeqs,
  type ThreadRowProgress,
  type ThreadRowState,
  type ThreadRowStatus,
} from "./fork-thread-row-state.js";
export {
  clearThreadRowStateAtOutputSeqs,
  forgetForwardedTerminalOutputSeq,
  listThreadTerminalLatestOutputSeqs,
  noteForwardedTerminalOutputSeq,
} from "./fork-thread-terminal-output-seqs.js";
export type { ThreadListEnrichmentScope } from "./thread-list-enrichment-scope.js";
export {
  clearTerminalAttention,
  clearPersistedDeviceHandoffAttention,
  deleteDeviceHandoffAttentionMarker,
  ensureTerminalAttentionTable,
  getDeviceHandoffAttentionMarker,
  getTerminalAttention,
  listDeviceHandoffAttentionMarkers,
  listTerminalAttention,
  setDeviceHandoffAttentionMarker,
  upsertTerminalAttention,
  type DeviceHandoffAttentionMarker,
  type TerminalAttentionKind,
  type TerminalAttentionRecord,
} from "./fork-terminal-attention.js";
export {
  listPendingTerminalDaemonCloses,
  queueTerminalDaemonClose,
  takePendingTerminalDaemonClose,
  type PendingTerminalDaemonClose,
} from "./fork-terminal-pending-daemon-closes.js";
export {
  appendRetainedTerminalOutputChunk,
  appendRetainedTerminalOutputChunks,
  dismissRetainedTerminalOutput,
  getRetainedTerminalOutput,
  markRetainedTerminalOutputExited,
  pruneRetainedTerminalOutput,
  TERMINAL_RETAINED_OUTPUT_BYTES,
  HOST_RETAINED_OUTPUT_BYTES,
  HOST_RETAINED_TERMINAL_LIMIT,
  NATIVE_TERMINAL_OUTPUT_RETENTION_MS,
  TERMINAL_OUTPUT_RETENTION_MS,
  type RetainedTerminalOutputChunk,
  type RetainedTerminalOutputAppendTimings,
} from "./fork-terminal-output.js";
export {
  awaitNativeTerminalSessionStart,
  settleNativeTerminalSessionStart,
  consumeNativeTerminalThreadLaunchInput,
  createNativeTerminalThread,
  deleteNativeTerminalThread,
  findNativeTerminalThreadBySession,
  getNativeTerminalThread,
  isNativeTerminalThread,
  listNativeTerminalThreadIds,
  listNativeTerminalThreadsByIds,
  listNativeTerminalThreadsNeedingStatusCheck,
  listNativeTerminalThreadsWithDisconnectedTerminal,
  recordNativeTerminalThreadSessionId,
  clearNativeTerminalThreadActivityEvidence,
  clearNativeTerminalThreadEvidence,
  rebindNativeTerminalThreadSessionId,
  stampNativeTerminalThreadActivity,
  stampNativeTerminalTranscriptEvidence,
  stampNativeTerminalThreadToolCall,
  setNativeTerminalThreadTerminal,
  type NativeTerminalThreadRecord,
  type RecordNativeSessionIdResult,
  type StampNativeTerminalActivityResult,
  setNativeTerminalToolCredential,
  getNativeTerminalToolCredential,
  deleteNativeTerminalToolCredential,
  type NativeTerminalToolCredentialRecord,
} from "./fork-native-terminal-threads.js";
export {
  getNativeThreadReply,
  upsertNativeThreadReply,
  type NativeThreadReply,
} from "./fork-native-thread-replies.js";
export {
  isSqliteBusyError,
  isSqliteForeignKeyConstraint,
  isSqliteUniqueConstraintOnColumns,
} from "./sqlite-errors.js";
export type { MigrationWarningLogger } from "./migrate.js";
export { deriveStoredEventItemFields } from "./stored-event-item-fields.js";
export {
  COMPLETED_EVENT_OUTPUT_RETENTION_MS,
  MAX_INLINE_OUTPUT_CHARS,
  RETAINED_EVENT_OUTPUT_TARGETS,
} from "./retained-event-output.js";
export { noopNotifier } from "./notifier.js";
export {
  nextPersistedRetryAt,
  persistedRetryExhausted,
} from "./persisted-retry.js";
export type { DbNotifier } from "./notifier.js";

export * from "./data/index.js";
