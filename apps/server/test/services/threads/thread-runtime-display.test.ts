import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  appendStoredThreadEvent,
  archiveThread,
  buildPinnedRootThreadListEnrichmentScope,
  buildProjectThreadListEnrichmentScope,
  buildThreadListEnrichmentScope,
  closeSession,
  createEnvironment,
  createPendingInteraction,
  createNativeTerminalThread,
  getNativeTerminalThread,
  recordNativeTerminalThreadSessionId,
  upsertTerminalAttention,
  clearTerminalAttention,
  createProject,
  createQueuedThreadMessage,
  createTerminalSession,
  createThread,
  insertEvents,
  hostDaemonSessions,
  listQueuedThreadMessages,
  listThreadsWithPendingInteractionState,
  listThreadsWithPendingInteractionStateForProjects,
  listActiveVisiblePinnedThreadRootsWithPendingInteractionState,
  noopNotifier,
  openSession,
  pinThread,
  putThreadRowState,
  searchThreadsWithPendingInteractionState,
  setNativeTerminalThreadTerminal,
  setQueuedThreadMessageFailureReason,
  stampNativeTerminalThreadActivity,
  upsertHost,
  updateThread,
  type DbConnection,
  type ThreadWithPendingInteractionState,
  getOwnerUserId,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import {
  LOCAL_AGENT_TASK_TYPE,
  formatClientTurnRequestIdSuffix,
  threadScope,
  turnScope,
} from "@bb/domain";
import {
  splitParentNotificationsChoice,
} from "@bb/domain/thread-parent-notifications-storage";
import type {
  ClientTurnRequestId,
  PromptInput,
  Thread,
  ThreadRuntimeState,
} from "@bb/domain";
import { moveThreadStatus } from "../../helpers/thread-status.js";
import { HOST_RECONNECT_GRACE_MS } from "../../../src/constants.js";
import {
  listPromptBannerActivityCandidateRows,
  resolveThreadRuntimeState,
  buildThreadStatusChangeMetadata,
  buildThreadStatusChangeMetadataByThreadId,
  toPluginThreadDtoFromThread,
  toThreadResponseFromThread,
  toThreadListEntryResponses,
} from "../../../src/services/threads/thread-runtime-display.js";
import { NotificationHub } from "../../../src/ws/hub.js";
import { createTestProviderRegistry } from "../../helpers/provider-registry.js";
import {
  toThreadListEntryResponsesForTest,
} from "../../helpers/thread-list-enrichment.js";

const providerRegistry = await createTestProviderRegistry();

interface SetupResult {
  db: DbConnection;
  hostId: string;
  hub: NotificationHub;
}

const nativeActivityLookupCounters = new WeakMap<
  DbConnection,
  { count: number }
>();

function countNativeActivityLookupStatements(
  db: DbConnection,
  work: () => void,
): number {
  let counter = nativeActivityLookupCounters.get(db);
  if (counter === undefined) {
    counter = { count: 0 };
    nativeActivityLookupCounters.set(db, counter);
    const originalPrepare = db.$client.prepare.bind(db.$client);
    const activeCounter = counter;
    db.$client.prepare = ((...args: Parameters<typeof db.$client.prepare>) => {
      const statement = originalPrepare(...args);
      if (String(args[0]).includes("last_evidence_at AS lastEvidenceAt")) {
        const originalAll = statement.all.bind(statement);
        statement.all = ((...allArgs: Parameters<typeof statement.all>) => {
          activeCounter.count += 1;
          return originalAll(...allArgs);
        }) as typeof statement.all;
      }
      return statement;
    }) as typeof db.$client.prepare;
  }
  const before = counter.count;
  work();
  return counter.count - before;
}

interface OpenTestSessionArgs {
  db: DbConnection;
  hostId: string;
  leaseExpiresAt?: number;
}

interface CloseTestSessionArgs {
  closeReason?: "daemon-disconnect" | "expired";
  closedAt: number;
  db: DbConnection;
  sessionId: string;
}

interface CreateThreadWithEnvironmentArgs {
  db: DbConnection;
  environmentProviderId?: string;
  hostId: string;
  providerId?: string;
  status?: Thread["status"];
}

interface ThreadWithPinSortKey extends Thread {
  pinSortKey: string | null;
}

interface CreateThreadListEntryArgs {
  environmentHostId: string | null;
  thread: ThreadWithPinSortKey;
}

const planPromptInput: PromptInput[] = [
  {
    type: "text",
    text: "/plan inspect the failing command",
    mentions: [
      {
        start: 0,
        end: 5,
        resource: {
          kind: "command",
          trigger: "/",
          name: "plan",
          source: "command",
          origin: "user",
          label: "plan",
          argumentHint: null,
        },
      },
    ],
  },
];

function turnRequestData({
  input,
  requestId,
}: {
  input: PromptInput[];
  requestId: ClientTurnRequestId;
}) {
  return {
    direction: "outbound",
    source: "tell",
    initiator: "user",
    senderThreadId: null,
    requestId,
    input,
    target: { kind: "new-turn" },
    request: { method: "turn/start", params: {} },
    execution: {
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "workspace-write",
      source: "client/turn/requested",
      serviceTier: "default",
    },
  } as const;
}

function setup(): SetupResult {
  const db = createMigratedConnection();
  const hub = new NotificationHub();
  const host = upsertHost(db, noopNotifier, {
    id: "host-runtime-display",
    name: "Runtime Display Host",
  });
  return { db, hostId: host.id, hub };
}

function registerTestDaemon(
  hub: NotificationHub,
  args: { hostId: string; sessionId: string },
): void {
  hub.registerDaemon(args.sessionId, args.hostId, {
    close() {},
    send() {},
  });
}

function openTestSession(args: OpenTestSessionArgs) {
  const session = openSession(args.db, {
    hostId: args.hostId,
    instanceId: `instance-${randomUUID()}`,
    hostName: "Runtime Display Host",
    dataDir: `/tmp/${args.hostId}`,
    protocolVersion: 1,
    heartbeatIntervalMs: 5_000,
    leaseTimeoutMs: 30_000,
  });

  if (args.leaseExpiresAt !== undefined) {
    args.db
      .update(hostDaemonSessions)
      .set({ leaseExpiresAt: args.leaseExpiresAt })
      .where(eq(hostDaemonSessions.id, session.id))
      .run();
  }

  return session;
}

function closeTestSession(args: CloseTestSessionArgs): void {
  closeSession(
    args.db,
    noopNotifier,
    args.sessionId,
    args.closeReason ?? "daemon-disconnect",
  );
  args.db
    .update(hostDaemonSessions)
    .set({
      closedAt: args.closedAt,
      updatedAt: args.closedAt,
    })
    .where(eq(hostDaemonSessions.id, args.sessionId))
    .run();
}

function createThreadWithEnvironment(args: CreateThreadWithEnvironmentArgs) {
  const suffix = randomUUID();
  const { project } = createProject(args.db, noopNotifier, {
    name: `Runtime Display Project ${suffix}`,
    source: {
      type: "local_path",
      hostId: args.hostId,
      path: `/tmp/${args.hostId}/project/${suffix}`,
    },
  });
  const environment = createEnvironment(args.db, noopNotifier, {
    providerOwnsPath: false,
    hostId: args.hostId,
    projectId: project.id,
    path: `/tmp/${args.hostId}/environment/${suffix}`,
    status: "ready",
    environmentProvider:
      args.environmentProviderId === undefined
        ? null
        : {
            environmentProviderId: args.environmentProviderId,
            instanceKey: null,
            selection: {
              machine: { type: "existing", hostId: args.hostId },
              inputs: null,
            },
          },
  });
  const thread = createThread(args.db, noopNotifier, {
    createdByUserId: getOwnerUserId(args.db),
    projectId: project.id,
    environmentId: environment.id,
    providerId: args.providerId ?? "codex",
    status: args.status ?? "active",
  });

  return { environment, project, thread };
}

function createLiveNativeReportingThread(args: {
  db: DbConnection;
  hostId: string;
}) {
  const { db, hostId } = args;
  const { environment, thread } = createThreadWithEnvironment({
    db,
    hostId,
    providerId: "claude-code",
  });
  createNativeTerminalThread(db, {
    threadId: thread.id,
    providerId: thread.providerId,
    nativeSessionId: `native-session-${thread.id}`,
    initialPrompt: null,
    initialImages: [],
    model: null,
  });
  const terminal = createTerminalSession(db, {
    threadId: thread.id,
    environmentId: environment.id,
    hostId,
    daemonSessionId: null,
    title: "Claude Code",
    initialCwd: environment.path ?? "/tmp",
    cols: 120,
    rows: 36,
    status: "running",
    now: 100_000,
  });
  setNativeTerminalThreadTerminal(db, {
    threadId: thread.id,
    terminalSessionId: terminal.id,
  });
  const receipt = stampNativeTerminalThreadActivity(db, {
    at: 100_000,
    terminalSessionId: terminal.id,
    threadId: thread.id,
  });
  return { receipt, thread };
}

function createThreadListEntry(
  args: CreateThreadListEntryArgs,
): ThreadWithPendingInteractionState {
  return {
    ...args.thread,
    createdByUserId: "usr_owner",
    ...splitParentNotificationsChoice(args.thread.parentNotifications),
    modelOverride: null,
    reasoningLevelOverride: null,
    storageDeletedAt: null,
    storageDeleteSeq: null,
    failureKind: null,
    statusChangedAt: args.thread.updatedAt,
    environmentBranchName: null,
    environmentPath: null,
    environmentStatus: null,
    environmentHostLifecycle: null,
    environmentProviderId: null,
    environmentIsWorktree: null,
    environmentHostId: args.environmentHostId,
    environmentName: null,
    hasPendingInteraction: false,
    startupContext: null,
  };
}

describe("thread runtime display", () => {
  it.each([false, true])(
    "shares pending interaction state with thread reads: %s",
    (pending) => {
      const { db, hub, hostId } = setup();
      try {
        const { thread } = createThreadWithEnvironment({ db, hostId });
        if (pending) {
          createPendingInteraction(db, {
            threadId: thread.id,
            providerId: thread.providerId,
            providerThreadId: "native-session",
            providerRequestId: "native-question",
            turnId: "turn-question",
            payload: JSON.stringify({ method: "AskUserQuestion" }),
          });
        }
        const deps = { db, hub, providerRegistry };
        const [listed] = toThreadListEntryResponsesForTest(deps, {
          threads: listThreadsWithPendingInteractionState(db, {
            threadIds: [thread.id],
          }),
        });
        const read = toThreadResponseFromThread(deps, { thread });
        expect(listed?.hasPendingInteraction).toBe(pending);
        expect(read).toHaveProperty(
          "hasPendingInteraction",
          listed?.hasPendingInteraction,
        );
        expect(listed?.listIndicator === "needs-input").toBe(pending);
        expect(read.runtime.displayStatus).toBe(listed?.runtime.displayStatus);
      } finally {
        db.$client.close();
      }
    },
  );

  it("keeps scoped list enrichment byte-identical for archived goal and task events", () => {
    const { db, hostId, hub } = setup();
    const archived = createThreadWithEnvironment({
      db,
      hostId,
      status: "idle",
    });
    const visible = createThreadWithEnvironment({ db, hostId, status: "idle" });
    const hidden = createThreadWithEnvironment({ db, hostId, status: "idle" });
    updateThread(db, noopNotifier, hidden.thread.id, { visibility: "hidden" });
    updateThread(db, noopNotifier, archived.thread.id, {
      title: "scopeidentity archived",
    });
    updateThread(db, noopNotifier, visible.thread.id, {
      title: "scopeidentity active",
    });
    updateThread(db, noopNotifier, hidden.thread.id, {
      title: "scopeidentity hidden",
    });
    appendStoredThreadEvent(db, noopNotifier, {
      threadId: archived.thread.id,
      scope: threadScope(),
      type: "thread/goal/updated",
      data: {
        providerThreadId: "provider-archived-goal",
        objective: "Finish archived work",
        status: "active",
        tokenBudget: null,
        tokensUsed: 10,
        timeUsedSeconds: 1,
      },
    });
    insertEvents(db, noopNotifier, [
      {
        threadId: archived.thread.id,
        sequence: 2,
        scope: turnScope("turn-archived-task"),
        type: "item/started",
        itemId: "task-archived",
        itemKind: "backgroundTask",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            id: "task-archived",
            type: "backgroundTask",
            taskType: LOCAL_AGENT_TASK_TYPE,
            description: "Archived task fixture",
            status: "pending",
            taskStatus: "running",
            foreground: false,
            skipTranscript: false,
          },
        }),
      },
      {
        threadId: visible.thread.id,
        sequence: 1,
        scope: turnScope("turn-visible-task"),
        type: "item/started",
        itemId: "task-visible",
        itemKind: "backgroundTask",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            id: "task-visible",
            type: "backgroundTask",
            taskType: LOCAL_AGENT_TASK_TYPE,
            description: "Active task fixture",
            status: "pending",
            taskStatus: "running",
            foreground: false,
            skipTranscript: false,
          },
        }),
      },
    ]);
    createQueuedThreadMessage(db, noopNotifier, {
      senderUserId: null,
      threadId: visible.thread.id,
      content: [{ type: "text", text: "queued", mentions: [] }],
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "auto",
      serviceTier: "default",
      waitingOn: { kind: "thread-busy" },
      sendAt: null,
      payload: { kind: "inline" },
      systemNotice: null,
    });
    putThreadRowState(db, visible.thread.id, {
      statuses: { review: { value: "Ready" } },
      progress: null,
    });
    archiveThread(db, noopNotifier, archived.thread.id);
    const options = { includeHidden: true };
    const threads = listThreadsWithPendingInteractionState(db, options);
    const deps = { db, hub, providerRegistry };
    const byIds = toThreadListEntryResponsesForTest(deps, { threads });
    const byQuery = toThreadListEntryResponses(deps, {
      threads,
      scope: buildThreadListEnrichmentScope(db, options),
    });
    expect(JSON.stringify(byQuery)).toBe(JSON.stringify(byIds));
    expect(
      byQuery.find((entry) => entry.id === archived.thread.id)?.activity
        .activeGoalCount,
    ).toBe(1);
    expect(
      byQuery.find((entry) => entry.id === visible.thread.id)?.activity
        .activeBackgroundAgentCount,
    ).toBe(1);
    expect(
      byQuery.find((entry) => entry.id === visible.thread.id)?.queuedWork,
    ).toBe("waiting");
    expect(
      byQuery.find((entry) => entry.id === visible.thread.id)?.rowState.statuses
        .review?.value,
    ).toBe("Ready");
    expect(byQuery.some((entry) => entry.id === hidden.thread.id)).toBe(true);
    expect(visible.thread.id).not.toBe(archived.thread.id);

    const search = searchThreadsWithPendingInteractionState(db, {
      query: "scopeidentity",
      limitPerGroup: 10,
    });
    for (const group of [search.active, search.archived]) {
      const threads = group.results.map((result) => result.thread);
      const byIds = toThreadListEntryResponsesForTest(deps, { threads });
      const bySearchScope = toThreadListEntryResponses(deps, {
        threads,
        scope: { kind: "ids", ids: threads.map((thread) => thread.id) },
      });
      expect(JSON.stringify(bySearchScope)).toBe(JSON.stringify(byIds));
    }

    const projectOptions = {
      archived: false,
      projectIds: [visible.project.id, hidden.project.id],
    };
    const projectThreads = listThreadsWithPendingInteractionStateForProjects(
      db,
      projectOptions,
    );
    const projectByIds = toThreadListEntryResponsesForTest(deps, {
      threads: projectThreads,
    });
    const projectByScope = toThreadListEntryResponses(deps, {
      threads: projectThreads,
      scope: buildProjectThreadListEnrichmentScope(db, projectOptions),
    });
    expect(JSON.stringify(projectByScope)).toBe(JSON.stringify(projectByIds));

    pinThread(db, noopNotifier, { threadId: visible.thread.id });
    const pinnedThreads =
      listActiveVisiblePinnedThreadRootsWithPendingInteractionState(db);
    const pinnedByIds = toThreadListEntryResponsesForTest(deps, {
      threads: pinnedThreads,
    });
    const pinnedByScope = toThreadListEntryResponses(deps, {
      threads: pinnedThreads,
      scope: buildPinnedRootThreadListEnrichmentScope(db),
    });
    expect(JSON.stringify(pinnedByScope)).toBe(JSON.stringify(pinnedByIds));
  });
  it("applies one receipt freshness policy to native list and detail status", () => {
    const { db, hostId, hub } = setup();
    const session = openTestSession({ db, hostId });
    registerTestDaemon(hub, { hostId, sessionId: session.id });
    const native = createThreadWithEnvironment({
      db,
      hostId,
      providerId: "claude-code",
    });
    const nativeTwo = createThreadWithEnvironment({
      db,
      hostId,
      providerId: "claude-code",
    });
    const ordinary = createThreadWithEnvironment({ db, hostId });
    for (const thread of [native.thread, nativeTwo.thread]) {
      createNativeTerminalThread(db, {
        threadId: thread.id,
        providerId: thread.providerId,
        nativeSessionId: `synthetic-session-${thread.id}`,
        initialPrompt: null,
        initialImages: [],
        model: null,
      });
      db.$client
        .prepare(
          "UPDATE fork_native_terminal_threads SET last_evidence_at = ? WHERE thread_id = ?",
        )
        .run(100_000, thread.id);
    }
    const nativeEntry = createThreadListEntry({
      environmentHostId: hostId,
      thread: native.thread,
    });
    const ordinaryEntry = createThreadListEntry({
      environmentHostId: hostId,
      thread: ordinary.thread,
    });
    const nativeTwoEntry = createThreadListEntry({
      environmentHostId: hostId,
      thread: nativeTwo.thread,
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(190_000);
    try {
      const oneNativeLookupStatements = countNativeActivityLookupStatements(
        db,
        () =>
          toThreadListEntryResponsesForTest(
            { db, hub, providerRegistry },
            { now: 190_000, threads: [nativeEntry, ordinaryEntry] },
          ),
      );
      const twoNativeLookupStatements = countNativeActivityLookupStatements(
        db,
        () =>
          toThreadListEntryResponsesForTest(
            { db, hub, providerRegistry },
            {
              now: 190_000,
              threads: [nativeEntry, nativeTwoEntry, ordinaryEntry],
            },
          ),
      );

      const fresh = toThreadListEntryResponsesForTest(
        { db, hub, providerRegistry },
        { now: 190_000, threads: [nativeEntry, nativeTwoEntry, ordinaryEntry] },
      );
      clock.mockReturnValue(190_001);
      const stale = toThreadListEntryResponsesForTest(
        { db, hub, providerRegistry },
        { now: 190_001, threads: [nativeEntry, nativeTwoEntry, ordinaryEntry] },
      );
      const detail = toThreadResponseFromThread(
        { db, hub, providerRegistry },
        { now: 190_001, thread: native.thread },
      );

      expect(fresh[0]?.runtime.nativeActivity?.confirmation).toBe("confirmed");
      expect(fresh[0]?.nativeTerminal).toBe(true);
      expect(fresh[0]?.listIndicator).toBe("working");
      expect(fresh[1]?.runtime.nativeActivity?.confirmation).toBe("confirmed");
      expect(fresh[1]?.listIndicator).toBe("working");
      expect(stale[0]?.runtime.nativeActivity?.confirmation).toBe(
        "unconfirmed",
      );
      expect(stale[0]?.listIndicator).toBe("activity-unreported");
      expect(stale[1]?.runtime.nativeActivity?.confirmation).toBe(
        "unconfirmed",
      );
      expect(stale[1]?.listIndicator).toBe("activity-unreported");
      expect(detail.runtime.nativeActivity?.confirmation).toBe("unconfirmed");
      expect(detail.nativeTerminal).toBe(true);
      expect(stale[2]?.runtime.nativeActivity).toBeUndefined();
      expect(stale[2]?.nativeTerminal).toBe(false);
      expect(stale[2]?.listIndicator).toBe("working");
      expect(oneNativeLookupStatements).toBe(1);
      expect(twoNativeLookupStatements).toBe(oneNativeLookupStatements);
    } finally {
      clock.mockRestore();
    }
  });

  it("projects native receipt freshness and edit policy through the plugin DTO", () => {
    const { db, hostId, hub } = setup();
    const { receipt, thread } = createLiveNativeReportingThread({ db, hostId });
    expect(receipt).toEqual({ updated: true, previousLastEvidenceAt: null });

    const pluginFresh = toPluginThreadDtoFromThread(
      { db, hub, providerRegistry },
      { now: 190_000, thread },
    );
    const detailFresh = toThreadResponseFromThread(
      { db, hub, providerRegistry },
      { now: 190_000, thread },
    );
    const pluginExpired = toPluginThreadDtoFromThread(
      { db, hub, providerRegistry },
      { now: 190_001, thread },
    );
    const detailExpired = toThreadResponseFromThread(
      { db, hub, providerRegistry },
      { now: 190_001, thread },
    );

    expect(pluginFresh.runtime.nativeActivity).toEqual({
      lastEvidenceAt: 100_000,
      freshForMs: 90_000,
      confirmation: "confirmed",
      evidenceKind: "holder-report",
    });
    expect(pluginFresh.runtime.nativeActivity).toEqual(
      detailFresh.runtime.nativeActivity,
    );
    expect(pluginExpired.runtime.nativeActivity).toEqual({
      lastEvidenceAt: 100_000,
      freshForMs: 90_000,
      confirmation: "unconfirmed",
      evidenceKind: "unknown",
    });
    expect(pluginExpired.runtime.nativeActivity).toEqual(
      detailExpired.runtime.nativeActivity,
    );
    expect(providerRegistry.supportsSessionRewind("claude-code")).toBe(true);
    expect(pluginFresh.canEditMessages).toBe(true);
    expect(pluginFresh.canEditMessages).toBe(detailFresh.canEditMessages);
  });

  it("keeps the plugin DTO safe without a registry and preserves registered editability", () => {
    const { db, hostId, hub } = setup();
    const { receipt, thread } = createLiveNativeReportingThread({ db, hostId });
    expect(receipt).toEqual({ updated: true, previousLastEvidenceAt: null });
    const ordinary = createThreadWithEnvironment({ db, hostId });

    const withoutRegistry = toPluginThreadDtoFromThread(
      { db, hub },
      { now: 190_000, thread },
    );
    const withRegistry = toPluginThreadDtoFromThread(
      { db, hub, providerRegistry },
      { now: 190_000, thread: ordinary.thread },
    );

    expect(withoutRegistry.runtime.nativeActivity).toBeUndefined();
    expect(withoutRegistry.canEditMessages).toBe(false);
    expect(providerRegistry.supportsSessionRewind("codex")).toBe(true);
    expect(withRegistry.canEditMessages).toBe(true);
  });

  it("preserves child completion activity in list and realtime payloads after reading and renaming", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const { db, hostId, hub } = setup();
      const { thread: parent } = createThreadWithEnvironment({
        db,
        hostId,
        status: "idle",
      });
      const child = createThread(db, noopNotifier, {
        createdByUserId: getOwnerUserId(db),
        projectId: parent.projectId,
        environmentId: parent.environmentId,
        parentThreadId: parent.id,
        providerId: parent.providerId,
        status: "active",
      });
      const deps = { db, hub, providerRegistry };
      vi.setSystemTime(2_000);
      expect(
        moveThreadStatus(deps, { threadId: child.id, move: "run.succeeded" })
          .applied,
      ).toBe(true);
      vi.setSystemTime(3_000);
      const renamed = updateThread(db, noopNotifier, child.id, {
        title: "Renamed",
        lastReadAt: 3_000,
      });
      if (renamed === null) throw new Error("thread missing after rename");
      const expected = {
        statusChangedAt: 2_000,
        latestAttentionAt: 1_000,
        updatedAt: 3_000,
      };
      const entries = toThreadListEntryResponsesForTest(deps, {
        threads: listThreadsWithPendingInteractionState(db, {
          projectId: parent.projectId,
        }),
      });
      expect(entries.find((entry) => entry.id === child.id)).toMatchObject(
        expected,
      );
      expect(
        buildThreadStatusChangeMetadata(deps, renamed).statusChange,
      ).toMatchObject(expected);
      expect(
        buildThreadStatusChangeMetadataByThreadId(deps, {
          environmentHostId: hostId,
          threads: [renamed],
        }).get(child.id)?.statusChange,
      ).toMatchObject(expected);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps active threads active while the host daemon websocket is registered", () => {
    const { db, hostId, hub } = setup();
    const now = 1_000;
    const session = openTestSession({
      db,
      hostId,
      leaseExpiresAt: now - 1,
    });
    registerTestDaemon(hub, { hostId, sessionId: session.id });

    expect(
      resolveThreadRuntimeState(
        { db, hub },
        { environmentHostId: hostId, failure: null, now, status: "active" },
      ),
    ).toEqual({
      displayStatus: "active",
      failure: null,
    } satisfies ThreadRuntimeState);
  });

  it("does not treat a fresh lease as active without a registered daemon websocket", () => {
    const { db, hostId, hub } = setup();
    const now = 1_000;
    openTestSession({
      db,
      hostId,
      leaseExpiresAt: now + 30_000,
    });

    expect(
      resolveThreadRuntimeState(
        { db, hub },
        { environmentHostId: hostId, failure: null, now, status: "active" },
      ),
    ).toEqual({
      displayStatus: "waiting-for-host",
      failure: null,
    } satisfies ThreadRuntimeState);
  });

  it("keeps an active thread active while its host's closed socket is within the reconnect grace", () => {
    const { db, hostId, hub } = setup();
    const now = 60_000;
    const session = openTestSession({ db, hostId });
    closeTestSession({
      closedAt: now - HOST_RECONNECT_GRACE_MS + 1_000,
      db,
      sessionId: session.id,
    });

    expect(
      resolveThreadRuntimeState(
        { db, hub },
        { environmentHostId: hostId, failure: null, now, status: "active" },
      ),
    ).toEqual({
      displayStatus: "active",
      failure: null,
    } satisfies ThreadRuntimeState);
  });

  it("keeps an active thread active while its reconnecting daemon has not registered its socket", () => {
    const { db, hostId, hub } = setup();
    const now = Date.now();
    const lost = openTestSession({ db, hostId });
    closeTestSession({
      closedAt: now - 1_000,
      db,
      sessionId: lost.id,
    });
    openTestSession({ db, hostId });

    expect(
      resolveThreadRuntimeState(
        { db, hub },
        { environmentHostId: hostId, failure: null, now, status: "active" },
      ),
    ).toEqual({
      displayStatus: "active",
      failure: null,
    } satisfies ThreadRuntimeState);
  });

  it("shows waiting-for-host as soon as the server closes a silent daemon session", () => {
    const { db, hostId, hub } = setup();
    const now = 60_000;
    const session = openTestSession({ db, hostId });
    closeTestSession({
      closeReason: "expired",
      closedAt: now - 1_000,
      db,
      sessionId: session.id,
    });

    expect(
      resolveThreadRuntimeState(
        { db, hub },
        { environmentHostId: hostId, failure: null, now, status: "active" },
      ),
    ).toEqual({
      displayStatus: "waiting-for-host",
      failure: null,
    } satisfies ThreadRuntimeState);
  });

  it("shows waiting-for-host after the reconnect grace expires", () => {
    const { db, hostId, hub } = setup();
    const now = 60_000;
    const session = openTestSession({ db, hostId });
    closeTestSession({
      closedAt: now - HOST_RECONNECT_GRACE_MS - 1,
      db,
      sessionId: session.id,
    });

    expect(
      resolveThreadRuntimeState(
        { db, hub },
        { environmentHostId: hostId, failure: null, now, status: "active" },
      ),
    ).toEqual({
      displayStatus: "waiting-for-host",
      failure: null,
    } satisfies ThreadRuntimeState);
  });

  it("does not require a host id for active threads without an environment host", () => {
    const { db, hub } = setup();

    expect(
      resolveThreadRuntimeState(
        { db, hub },
        {
          environmentHostId: null,
          failure: null,
          now: 1_000,
          status: "active",
        },
      ),
    ).toEqual({
      displayStatus: "active",
      failure: null,
    } satisfies ThreadRuntimeState);
  });

  it("carries the producing environment provider into the list entry", () => {
    const { db, hostId, hub } = setup();
    const provided = createThreadWithEnvironment({
      db,
      hostId,
      environmentProviderId: "git-worktree",
    });
    const checkout = createThreadWithEnvironment({ db, hostId });

    const providerIdByThreadId = new Map(
      [provided, checkout].flatMap(({ project }) =>
        toThreadListEntryResponsesForTest(
          { db, hub, providerRegistry },
          {
            now: 1_000,
            threads: listThreadsWithPendingInteractionState(db, {
              projectId: project.id,
            }),
          },
        ).map((entry) => [entry.id, entry.environmentProviderId]),
      ),
    );

    expect(providerIdByThreadId.get(provided.thread.id)).toBe("git-worktree");
    expect(providerIdByThreadId.get(checkout.thread.id)).toBeNull();
  });
  it("reports the selected machine before a new thread has an environment", () => {
    const { db, hostId, hub } = setup();
    const { project } = createThreadWithEnvironment({ db, hostId });
    const thread = createThread(db, noopNotifier, {
      createdByUserId: getOwnerUserId(db),
      projectId: project.id,
      environmentId: null,
      providerId: "codex",
      status: "pending",
      startupContext: JSON.stringify({
        kind: "pending",
        environmentIntent: {
          type: "provider",
          environmentProviderId: "git-worktree",
          machine: { type: "existing", hostId },
          inputs: null,
          selectionResolved: true,
        },
        fork: null,
        startedOnBehalfOf: null,
        titleProvided: false,
      }),
    });

    const [entry] = toThreadListEntryResponsesForTest(
      { db, hub, providerRegistry },
      {
        threads: listThreadsWithPendingInteractionState(db, {
          projectId: project.id,
        }).filter((row) => row.id === thread.id),
      },
    );

    expect(entry?.environmentHostId).toBe(hostId);
    expect(entry?.environmentId).toBeNull();
  });

  it("resolves list entry runtime from daemon registration per host", () => {
    const { db, hostId, hub } = setup();
    const now = 1_000;
    const session = openTestSession({
      db,
      hostId,
      leaseExpiresAt: now - 1,
    });
    registerTestDaemon(hub, { hostId, sessionId: session.id });
    const first = createThreadWithEnvironment({ db, hostId });
    const second = createThreadWithEnvironment({ db, hostId });
    const noHost = createThreadWithEnvironment({
      db,
      hostId,
      status: "active",
    });

    const entries = toThreadListEntryResponsesForTest(
      { db, hub, providerRegistry },
      {
        now,
        threads: [
          createThreadListEntry({
            environmentHostId: hostId,
            thread: first.thread,
          }),
          createThreadListEntry({
            environmentHostId: hostId,
            thread: second.thread,
          }),
          createThreadListEntry({
            environmentHostId: null,
            thread: noHost.thread,
          }),
        ],
      },
    );

    expect(entries.map((entry) => entry.runtime)).toEqual([
      {
        displayStatus: "active",
        failure: null,
      },
      {
        displayStatus: "active",
        failure: null,
      },
      {
        displayStatus: "active",
        failure: null,
      },
    ] satisfies ThreadRuntimeState[]);
  });

  it("reports each thread's queued work, with a failure outranking a wait and bb notices alone not counting as a wait", () => {
    const { db, hostId, hub } = setup();
    const empty = createThreadWithEnvironment({ db, hostId, status: "idle" });
    const waiting = createThreadWithEnvironment({ db, hostId, status: "idle" });
    const failed = createThreadWithEnvironment({ db, hostId, status: "idle" });
    const noticesOnly = createThreadWithEnvironment({
      db,
      hostId,
      status: "idle",
    });
    const noticeAndMessage = createThreadWithEnvironment({
      db,
      hostId,
      status: "idle",
    });
    const notice = { kind: "child-completed" as const, subject: null };

    for (const { thread, count, systemNotices } of [
      { thread: waiting.thread, count: 1, systemNotices: 0 },
      { thread: failed.thread, count: 2, systemNotices: 0 },
      { thread: noticesOnly.thread, count: 2, systemNotices: 2 },
      { thread: noticeAndMessage.thread, count: 2, systemNotices: 1 },
    ]) {
      for (let index = 0; index < count; index += 1) {
        createQueuedThreadMessage(db, noopNotifier, {
          senderUserId: null,
          threadId: thread.id,
          content: [{ type: "text", text: `queued ${index}`, mentions: [] }],
          model: "gpt-5",
          reasoningLevel: "medium",
          permissionMode: "auto",
          serviceTier: "default",
          waitingOn: { kind: "thread-busy" },
          sendAt: null,
          payload: { kind: "inline" },
          systemNotice: index < systemNotices ? notice : null,
        });
      }
    }
    const failedRow = listQueuedThreadMessages(db, failed.thread.id)[0]!;
    setQueuedThreadMessageFailureReason(db, noopNotifier, {
      id: failedRow.id,
      threadId: failed.thread.id,
      failureReason: "The message could not be sent.",
      now: Date.now(),
      retryDelaysMs: [],
    });

    const entries = toThreadListEntryResponsesForTest(
      { db, hub, providerRegistry },
      {
        now: 1_000,
        threads: [
          empty.thread,
          waiting.thread,
          failed.thread,
          noticesOnly.thread,
          noticeAndMessage.thread,
        ].map((thread) =>
          createThreadListEntry({
            environmentHostId: hostId,
            thread: { ...thread, pinSortKey: null },
          }),
        ),
      },
    );

    expect(entries.map((entry) => entry.queuedWork)).toEqual([
      "none",
      "waiting",
      "failed",
      "none",
      "waiting",
    ]);
  });

  it("builds active list entries above the SQLite variable limit", () => {
    const { db, hostId, hub } = setup();
    const { thread } = createThreadWithEnvironment({ db, hostId });
    const template = createThreadListEntry({
      environmentHostId: null,
      thread,
    });
    const threads = Array.from({ length: 32_767 }, (_, index) => ({
      ...template,
      id: `thr_variable_limit_${index}`,
    }));

    expect(
      toThreadListEntryResponses(
        { db, hub, providerRegistry },
        {
          now: 1_000,
          threads,
          scope: { kind: "ids", ids: threads.map((candidate) => candidate.id) },
        },
      ),
    ).toHaveLength(32_767);
  });

  it("marks list entries active for an open Plan turn but never for a Goal", () => {
    const { db, hostId, hub } = setup();
    const activePlan = createThreadWithEnvironment({ db, hostId });
    const completedPlan = createThreadWithEnvironment({ db, hostId });
    const activeGoal = createThreadWithEnvironment({ db, hostId });
    const clearedGoal = createThreadWithEnvironment({ db, hostId });
    const concurrentPlanGoal = createThreadWithEnvironment({ db, hostId });
    const claudePlan = createThreadWithEnvironment({
      db,
      hostId,
      providerId: "claude-code",
    });
    const activePlanRequestId = formatClientTurnRequestIdSuffix({
      suffix: "23456789ab",
    });
    const completedPlanRequestId = formatClientTurnRequestIdSuffix({
      suffix: "23456789ac",
    });
    const concurrentPlanRequestId = formatClientTurnRequestIdSuffix({
      suffix: "23456789ad",
    });
    const claudePlanRequestId = formatClientTurnRequestIdSuffix({
      suffix: "23456789ae",
    });

    appendStoredThreadEvent(db, noopNotifier, {
      threadId: activePlan.thread.id,
      scope: threadScope(),
      type: "client/turn/requested",
      data: turnRequestData({
        input: planPromptInput,
        requestId: activePlanRequestId,
      }),
    });
    appendStoredThreadEvent(db, noopNotifier, {
      threadId: activePlan.thread.id,
      scope: turnScope("turn-active-plan"),
      providerThreadId: "provider-active-plan",
      type: "turn/input/accepted",
      data: {
        providerThreadId: "provider-active-plan",
        clientRequestId: activePlanRequestId,
      },
    });

    appendStoredThreadEvent(db, noopNotifier, {
      threadId: completedPlan.thread.id,
      scope: threadScope(),
      type: "client/turn/requested",
      data: turnRequestData({
        input: planPromptInput,
        requestId: completedPlanRequestId,
      }),
    });
    appendStoredThreadEvent(db, noopNotifier, {
      threadId: completedPlan.thread.id,
      scope: turnScope("turn-completed-plan"),
      providerThreadId: "provider-completed-plan",
      type: "turn/input/accepted",
      data: {
        providerThreadId: "provider-completed-plan",
        clientRequestId: completedPlanRequestId,
      },
    });
    appendStoredThreadEvent(db, noopNotifier, {
      threadId: completedPlan.thread.id,
      scope: turnScope("turn-completed-plan"),
      providerThreadId: "provider-completed-plan",
      type: "turn/completed",
      data: {
        providerThreadId: "provider-completed-plan",
        status: "completed",
      },
    });

    appendStoredThreadEvent(db, noopNotifier, {
      threadId: activeGoal.thread.id,
      scope: threadScope(),
      providerThreadId: "provider-active-goal",
      type: "thread/goal/updated",
      data: {
        providerThreadId: "provider-active-goal",
        objective: "Finish the sidebar activity indicator",
        status: "active",
        tokenBudget: 10_000,
        tokensUsed: 512,
        timeUsedSeconds: 42,
      },
    });
    appendStoredThreadEvent(db, noopNotifier, {
      threadId: clearedGoal.thread.id,
      scope: threadScope(),
      providerThreadId: "provider-cleared-goal",
      type: "thread/goal/updated",
      data: {
        providerThreadId: "provider-cleared-goal",
        objective: "This goal was cleared",
        status: "active",
        tokenBudget: null,
        tokensUsed: 128,
        timeUsedSeconds: 10,
      },
    });
    appendStoredThreadEvent(db, noopNotifier, {
      threadId: clearedGoal.thread.id,
      scope: threadScope(),
      providerThreadId: "provider-cleared-goal",
      type: "thread/goal/cleared",
      data: { providerThreadId: "provider-cleared-goal" },
    });
    for (const [target, requestId, turnId, providerThreadId] of [
      [
        concurrentPlanGoal,
        concurrentPlanRequestId,
        "turn-concurrent-plan-goal",
        "provider-concurrent-plan-goal",
      ],
      [
        claudePlan,
        claudePlanRequestId,
        "turn-claude-plan",
        "provider-claude-plan",
      ],
    ] as const) {
      appendStoredThreadEvent(db, noopNotifier, {
        threadId: target.thread.id,
        scope: threadScope(),
        type: "client/turn/requested",
        data: turnRequestData({ input: planPromptInput, requestId }),
      });
      appendStoredThreadEvent(db, noopNotifier, {
        threadId: target.thread.id,
        scope: turnScope(turnId),
        providerThreadId,
        type: "turn/input/accepted",
        data: { providerThreadId, clientRequestId: requestId },
      });
    }
    appendStoredThreadEvent(db, noopNotifier, {
      threadId: concurrentPlanGoal.thread.id,
      scope: threadScope(),
      providerThreadId: "provider-concurrent-plan-goal",
      type: "thread/goal/updated",
      data: {
        providerThreadId: "provider-concurrent-plan-goal",
        objective: "Keep working while planning",
        status: "active",
        tokenBudget: null,
        tokensUsed: 64,
        timeUsedSeconds: 5,
      },
    });

    const entries = toThreadListEntryResponsesForTest(
      { db, hub, providerRegistry },
      {
        threads: [
          createThreadListEntry({
            environmentHostId: hostId,
            thread: activePlan.thread,
          }),
          createThreadListEntry({
            environmentHostId: hostId,
            thread: completedPlan.thread,
          }),
          createThreadListEntry({
            environmentHostId: hostId,
            thread: activeGoal.thread,
          }),
          createThreadListEntry({
            environmentHostId: hostId,
            thread: clearedGoal.thread,
          }),
          createThreadListEntry({
            environmentHostId: hostId,
            thread: concurrentPlanGoal.thread,
          }),
          createThreadListEntry({
            environmentHostId: hostId,
            thread: claudePlan.thread,
          }),
        ],
      },
    );
    const activityByThreadId = new Map(
      entries.map((entry) => [entry.id, entry.activity]),
    );

    expect(activityByThreadId.get(activePlan.thread.id)).toMatchObject({
      activePlanModeCount: 1,
    });
    expect(activityByThreadId.get(completedPlan.thread.id)).toMatchObject({
      activePlanModeCount: 0,
    });
    expect(activityByThreadId.get(activeGoal.thread.id)).toMatchObject({
      activePlanModeCount: 0,
    });
    expect(activityByThreadId.get(clearedGoal.thread.id)).toMatchObject({
      activePlanModeCount: 0,
    });
    expect(activityByThreadId.get(concurrentPlanGoal.thread.id)).toMatchObject({
      activePlanModeCount: 1,
    });
    expect(activityByThreadId.get(claudePlan.thread.id)).toMatchObject({
      activePlanModeCount: 1,
    });
  });

  it("reads open accepted inputs only for threads that can show active plan mode", () => {
    const { db, hostId, hub } = setup();
    const active = createThreadWithEnvironment({ db, hostId });
    const idle = createThreadWithEnvironment({ db, hostId, status: "idle" });
    const requestIds = new Map([
      [active.thread.id, formatClientTurnRequestIdSuffix({ suffix: "23456789af" })],
      [idle.thread.id, formatClientTurnRequestIdSuffix({ suffix: "23456789ag" })],
    ]);
    for (const { thread } of [active, idle]) {
      const requestId = requestIds.get(thread.id) ?? "";
      appendStoredThreadEvent(db, noopNotifier, {
        threadId: thread.id,
        scope: threadScope(),
        type: "client/turn/requested",
        data: turnRequestData({ input: planPromptInput, requestId }),
      });
      appendStoredThreadEvent(db, noopNotifier, {
        threadId: thread.id,
        scope: turnScope(`turn-${thread.id}`),
        providerThreadId: `provider-${thread.id}`,
        type: "turn/input/accepted",
        data: {
          providerThreadId: `provider-${thread.id}`,
          clientRequestId: requestId,
        },
      });
    }

    const rows = listPromptBannerActivityCandidateRows(
      { db, hub, providerRegistry },
      [active.thread, idle.thread],
      { kind: "ids", ids: [active.thread.id, idle.thread.id] },
    );

    expect(
      rows.filter((row) => row.type === "turn/input/accepted").map((row) => row.threadId),
    ).toEqual([active.thread.id]);
    expect(rows.some((row) => row.threadId === idle.thread.id)).toBe(false);
  });
});

it.each([false, true])(
  "projects clean=%s in plugin event DTOs and batches error-thread lookup",
  (clean) => {
    const { db, hostId, hub } = setup();
    const threads = [
      createThreadWithEnvironment({ db, hostId }),
      createThreadWithEnvironment({ db, hostId }),
    ].map(({ thread }) => ({ ...thread, status: "error" as const }));
    for (const thread of threads) {
      createNativeTerminalThread(db, {
        threadId: thread.id,
        providerId: thread.providerId,
        nativeSessionId: `session-${thread.id}`,
        initialPrompt: null,
        initialImages: [],
        model: null,
      });
      if (clean)
        db.$client
          .prepare(
            "UPDATE fork_native_terminal_threads SET terminal_session_id = 'terminal', lost_idle_terminal_session_id = 'terminal' WHERE thread_id = ?",
          )
          .run(thread.id);
    }
    const entries = threads.map((thread) =>
      createThreadListEntry({ environmentHostId: hostId, thread }),
    );
    expect(
      countNativeActivityLookupStatements(db, () => {
        const rows = toThreadListEntryResponsesForTest(
          { db, hub, providerRegistry },
          { threads: entries },
        );
        expect(rows.map((row) => row.runtime.nativeSessionExit)).toEqual([
          clean ? "clean" : undefined,
          clean ? "clean" : undefined,
        ]);
      }),
    ).toBe(1);
    for (const thread of threads) {
      expect(
        toPluginThreadDtoFromThread({ db, hub, providerRegistry }, { thread }),
      ).toMatchObject({
        status: clean ? "idle" : "error",
        runtime: { displayStatus: clean ? "idle" : "error" },
      });
    }
  },
);

it.each(["active", "idle"] as const)(
  "preserves ambiguous native attention in list and header while %s until input clears it",
  (status) => {
    const { db, hostId, hub } = setup();
    const { thread: storedThread } = createLiveNativeReportingThread({
      db,
      hostId,
    });
    const thread = { ...storedThread, status };
    const terminalId = getNativeTerminalThread(
      db,
      thread.id,
    )!.terminalSessionId!;
    upsertTerminalAttention(db, {
      terminalSessionId: terminalId,
      seq: 1,
      daemonSeq: 1,
      kind: "bell",
      title: null,
      body: null,
      attentionAt: 100_001,
    });
    const deps = { db, hub, providerRegistry };
    const detail = () => toThreadResponseFromThread(deps, { thread });
    const list = () =>
      toThreadListEntryResponsesForTest(deps, {
        threads: [createThreadListEntry({ thread, environmentHostId: hostId })],
      });
    expect(detail().hasPendingInteraction).toBe(false);
    expect(list()[0]?.hasPendingInteraction).toBe(false);
    expect(list()[0]?.listIndicator).toBe("check-terminal");
    clearTerminalAttention(db, terminalId, 100_002);
    expect(detail().hasPendingInteraction).toBe(false);
    expect(list()[0]?.hasPendingInteraction).toBe(false);
    expect(list()[0]?.listIndicator).not.toBe("check-terminal");
    db.$client.close();
  },
);

it("keeps a real pending question ahead of a concurrent terminal signal", () => {
  const { db, hostId, hub } = setup();
  try {
    const { thread } = createLiveNativeReportingThread({ db, hostId });
    const terminalId = getNativeTerminalThread(
      db,
      thread.id,
    )!.terminalSessionId!;
    upsertTerminalAttention(db, {
      terminalSessionId: terminalId,
      seq: 1,
      daemonSeq: 1,
      kind: "bell",
      title: null,
      body: null,
      attentionAt: 100_001,
    });
    createPendingInteraction(db, {
      threadId: thread.id,
      providerId: thread.providerId,
      providerThreadId: "native-session",
      providerRequestId: "native-question",
      turnId: "turn-question",
      payload: JSON.stringify({ method: "AskUserQuestion" }),
    });
    const deps = { db, hub, providerRegistry };
    const [entry] = toThreadListEntryResponsesForTest(deps, {
      threads: listThreadsWithPendingInteractionState(db, {
        threadIds: [thread.id],
      }),
    });
    expect(entry?.listIndicator).toBe("needs-input");
    expect(entry?.hasPendingInteraction).toBe(true);
    expect(
      toThreadResponseFromThread(deps, { thread }).hasPendingInteraction,
    ).toBe(true);
  } finally {
    db.$client.close();
  }
});

it.each(["bell", "osc-9", "osc-99", "osc-777"] as const)(
  "keeps idle unbound CLIs neutral and holds pre-binding %s attention until input",
  (kind) => {
    const { db, hostId, hub } = setup();
    const { thread } = createLiveNativeReportingThread({ db, hostId });
    db.$client
      .prepare(
        "UPDATE fork_native_terminal_threads SET native_session_id = NULL WHERE thread_id = ?",
      )
      .run(thread.id);
    const deps = { db, hub, providerRegistry };
    const detail = () => toThreadResponseFromThread(deps, { thread });
    const list = () =>
      toThreadListEntryResponsesForTest(deps, {
        threads: [createThreadListEntry({ thread, environmentHostId: hostId })],
      });
    expect(detail().hasPendingInteraction).toBe(false);
    expect(list()[0]?.hasPendingInteraction).toBe(false);
    const terminalId = getNativeTerminalThread(
      db,
      thread.id,
    )!.terminalSessionId!;
    upsertTerminalAttention(db, {
      terminalSessionId: terminalId,
      seq: 1,
      daemonSeq: 1,
      kind,
      title: null,
      body: null,
      attentionAt: Date.now(),
    });
    expect(detail().hasPendingInteraction).toBe(false);
    expect(list()[0]?.listIndicator).toBe("check-terminal");
    recordNativeTerminalThreadSessionId(db, {
      threadId: thread.id,
      nativeSessionId: "bound",
    });
    expect(detail().hasPendingInteraction).toBe(false);
    expect(list()[0]?.listIndicator).toBe("check-terminal");
    clearTerminalAttention(db, terminalId, Date.now());
    expect(detail().hasPendingInteraction).toBe(false);
    expect(list()[0]?.hasPendingInteraction).toBe(false);
    upsertTerminalAttention(db, {
      terminalSessionId: terminalId,
      seq: 2,
      daemonSeq: 2,
      kind,
      title: null,
      body: null,
      attentionAt: Date.now(),
    });
    expect(detail().hasPendingInteraction).toBe(false);
    expect(list()[0]?.listIndicator).toBe("check-terminal");
    recordNativeTerminalThreadSessionId(db, {
      threadId: thread.id,
      nativeSessionId: "bound",
    });
    expect(detail().hasPendingInteraction).toBe(false);
    db.$client.close();
  },
);
