import {
  createNativeTerminalThread,
  createTerminalSession,
  deleteNativeTerminalThread,
  setNativeTerminalThreadTerminal,
  deleteNativeParentNotices,
  getNativeParentNoticeDeliveredAt,
  getNativeTerminalThread,
  getThread,
  insertNativeParentNotice,
  listNativeParentNotices,
  listParentsWithNativeParentNotices,
  recordNativeParentNoticeDelivery,
  listQueuedThreadMessages,
  threads,
} from "@bb/db";
import { eq } from "drizzle-orm";
import { QUEUED_MESSAGE_INBOX_WAITING_ON } from "@bb/domain/queued-message-inbox";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
} from "@bb/domain";
import {
  groupHostDaemonEvents,
  hostDaemonServerWsMessageSchema,
  type HostDaemonEventEnvelope,
  type HostDaemonServerWsMessage,
} from "@bb/host-daemon-contract";
import { threadResponseSchema } from "@bb/server-contract";
import type {
  MessageDispatchHookContext,
  PluginHookName,
} from "@get-bb/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  invokePluginInline,
  setPluginHookProvider,
  type PluginHookRegistration,
} from "../../src/services/plugins/plugin-hook-registry.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import {
  runPeriodicSweeps,
  runStartupRecoverySweep,
} from "../../src/services/system/periodic-sweeps.js";
import {
  enqueueNativeParentNotice,
  sweepNativeParentNotices,
} from "../../src/services/threads/native-parent-notices.js";
import { requestChildThreadNeedsAttentionNotification } from "../../src/services/interactions/pending-interaction-parent-notice.js";
import { recordNativeTerminalActivity } from "../../src/services/threads/native-terminal-activity.js";
import { DAEMON_RESTARTED_PENDING_INTERACTION_REASON } from "../../src/services/interactions/pending-interactions.js";
import * as nativeTerminalThreads from "../../src/services/threads/native-terminal-threads.js";
import { ApiError } from "../../src/errors.js";
import { QUEUED_MESSAGE_INBOX_HOLD_LIMIT_MS } from "@bb/domain/queued-message-inbox";
import * as parentMessages from "../../src/services/threads/parent-system-messages.js";
import { internalAuthHeaders } from "../helpers/commands.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";

type TerminalOpenMessage = Extract<
  HostDaemonServerWsMessage,
  { type: "terminal.open" }
>;

interface FakeDaemonSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
  sentMessages: string[];
}

interface Fixture {
  environmentId: string;
  harness: TestAppHarness;
  hostId: string;
  projectId: string;
  sessionId: string;
  socket: FakeDaemonSocket;
}

interface FakeClaudeTui {
  draw(text: string): void;
  inputs(): string[];
  pastes(): string[];
  stop(): void;
}

const BORDER = "\u2500".repeat(40);
const EMPTY_PROMPT_SCREEN = `\u001b[2J\u001b[1;1H\u23fa ok\r\n${BORDER}\r\n\u276f\u00a0\r\n${BORDER}\r\n  Sonnet 5.5`;
const TYPED_PROMPT_SCREEN = `\u001b[3;1H\u001b[2K\u276f owner is typing`;
const UNAUTHORIZED_DETAIL =
  "Failed to authenticate. API Error: 401 Invalid bearer token.";
const NOTICE_TAIL = /-- bb, \d\d:\d\d:\d\d$/u;

const harnesses: TestAppHarness[] = [];

afterEach(async () => {
  setPluginHookProvider(undefined);
  for (const harness of harnesses.splice(0)) {
    for (const parentThreadId of listParentsWithNativeParentNotices(
      harness.db,
    )) {
      deleteNativeParentNotices(
        harness.db,
        listNativeParentNotices(harness.db, parentThreadId).map(
          (row) => row.id,
        ),
      );
    }
    await harness.cleanup();
  }
});

const AT_LIMIT_REASON = "12 of 12 running on host native-host";

type HookDecision = { action: "proceed" } | { action: "wait"; reason: string };

function installDispatchHook(
  decide: () => HookDecision,
): MessageDispatchHookContext[] {
  const seen: MessageDispatchHookContext[] = [];
  const registry: {
    [K in PluginHookName]: PluginHookRegistration<K>[];
  } = {
    "experimental_thread.configure": [],
    "experimental_thread.route": [],
    "message.dispatch": [
      {
        pluginId: "native-notice-admission-test",
        handler: (context) => {
          seen.push(context);
          return decide();
        },
      },
    ],
    "thread.delete_finalize": [],
  };
  setPluginHookProvider({
    listHooks: (hook) => registry[hook],
    invokeHook: (_pluginId, _label, run) => invokePluginInline(run),
    decisionTimeoutMs: 10_000,
    isLoadingPlugins: () => false,
  });
  return seen;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

function daemonMessages(socket: FakeDaemonSocket): HostDaemonServerWsMessage[] {
  return socket.sentMessages.map((message) =>
    hostDaemonServerWsMessageSchema.parse(JSON.parse(message)),
  );
}

async function createFixture(): Promise<Fixture> {
  const harness = await createTestAppHarness({});
  harnesses.push(harness);
  const seeded = seedHostSession(harness.deps, { id: "native-host" });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: seeded.host.id,
    path: "/tmp/native-project",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: seeded.host.id,
    path: "/tmp/native-workspace",
    projectId: project.id,
    status: "ready",
  });
  const sentMessages: string[] = [];
  const socket: FakeDaemonSocket = {
    close: vi.fn(),
    send: vi.fn((data: string) => {
      sentMessages.push(data);
    }),
    sentMessages,
  };
  harness.hub.registerDaemon(seeded.session.id, seeded.host.id, socket);
  return {
    environmentId: environment.id,
    harness,
    hostId: seeded.host.id,
    projectId: project.id,
    sessionId: seeded.session.id,
    socket,
  };
}

async function waitForTerminalOpen(
  socket: FakeDaemonSocket,
): Promise<TerminalOpenMessage> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const open = daemonMessages(socket).find(
      (message): message is TerminalOpenMessage =>
        message.type === "terminal.open",
    );
    if (open !== undefined) return open;
    await sleep(5);
  }
  throw new Error("Timed out waiting for terminal.open");
}

async function openRunningClaudeParent(fixture: Fixture) {
  const response = await fixture.harness.app.request("/api/v1/threads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: fixture.projectId,
      providerId: "claude-code",
      origin: "cli",
      input: [{ type: "text", text: "Coordinate the child threads" }],
      environment: { type: "reuse", environmentId: fixture.environmentId },
      nativeTerminal: true,
    }),
  });
  expect(response.status).toBe(201);
  const thread = threadResponseSchema.parse(await readJson(response));
  const open = await waitForTerminalOpen(fixture.socket);
  fixture.harness.deps.terminalSessions.handleDaemonTerminalMessage({
    hostId: fixture.hostId,
    sessionId: fixture.sessionId,
    message: {
      type: "terminal.opened",
      requestId: open.requestId,
      terminalId: open.terminalId,
      shell: "/bin/zsh",
      title: "zsh",
      initialCwd: "/tmp/native-workspace",
      cols: open.cols,
      rows: open.rows,
    },
  });
  await waitFor(
    () =>
      getThread(fixture.harness.db, thread.id)?.status === "idle" &&
      getNativeTerminalThread(fixture.harness.db, thread.id)
        ?.terminalSessionId === open.terminalId,
    3_000,
  );
  return { open, thread };
}

function startFakeClaudeTui(
  fixture: Fixture,
  terminalId: string,
  initialScreen: string,
): FakeClaudeTui {
  let nextSeq = 0;
  let handled = 0;
  let pasteCount = 0;
  const output: { seq: number; dataBase64: string }[] = [];
  const draw = (text: string) => {
    const chunk = {
      seq: nextSeq,
      dataBase64: Buffer.from(text, "utf8").toString("base64"),
    };
    output.push(chunk);
    fixture.harness.deps.terminalSessions.handleDaemonTerminalMessage({
      hostId: fixture.hostId,
      sessionId: fixture.sessionId,
      message: { type: "terminal.output", terminalId, chunk },
    });
    nextSeq += 1;
  };
  draw(initialScreen);
  const timer = setInterval(() => {
    const messages = daemonMessages(fixture.socket);
    for (const message of messages.slice(handled)) {
      if (
        message.type === "host-rpc.request" &&
        message.command.type === "native_terminal.read_transcript_tail"
      ) {
        fixture.harness.deps.hub.recordHostOnlineRpcResponse({
          sessionId: fixture.sessionId,
          message: {
            type: "host-rpc.response",
            requestId: message.requestId,
            commandType: message.command.type,
            ok: false,
            errorCode: "transcript_unavailable",
            errorMessage: "The fake terminal keeps no transcript",
          },
        });
        continue;
      }
      if (
        message.type === "terminal.attach" &&
        message.terminalId === terminalId
      ) {
        fixture.harness.deps.terminalSessions.handleDaemonTerminalMessage({
          hostId: fixture.hostId,
          sessionId: fixture.sessionId,
          message: {
            type: "terminal.replay",
            requestId: message.requestId,
            terminalId,
            chunks: output.filter((chunk) => chunk.seq >= message.sinceSeq),
            replayStartSeq: message.sinceSeq,
            nextSeq,
          },
        });
        continue;
      }
      if (
        message.type !== "terminal.input" ||
        message.terminalId !== terminalId
      ) {
        continue;
      }
      const text = Buffer.from(message.dataBase64, "base64").toString("utf8");
      const pasted = /^\u001b\[200~([\s\S]*)\u001b\[201~$/u.exec(text);
      if (pasted !== null) {
        pasteCount += 1;
        const lines = (pasted[1] ?? "").split("\n").length - 1;
        draw(
          `\u001b[3;1H\u001b[2K\u276f [Pasted text #${pasteCount} +${lines} lines]`,
        );
      } else if (text === "\r") {
        draw(`\u001b[3;1H\u001b[2K\u276f\u00a0`);
      }
    }
    handled = messages.length;
  }, 5);
  const inputs = () =>
    daemonMessages(fixture.socket).flatMap((message) =>
      message.type === "terminal.input" && message.terminalId === terminalId
        ? [Buffer.from(message.dataBase64, "base64").toString("utf8")]
        : [],
    );
  return {
    draw,
    inputs,
    pastes: () =>
      inputs().flatMap((text) => {
        const pasted = /^\u001b\[200~([\s\S]*)\u001b\[201~$/u.exec(text);
        return pasted === null ? [] : [pasted[1] ?? ""];
      }),
    stop: () => clearInterval(timer),
  };
}

function seedChild(
  fixture: Fixture,
  parentThreadId: string,
  index: number,
  parentNotifications: "auto" | "inbox" = "auto",
) {
  const providerThreadId = `child-session-${index}`;
  const child = seedThread(fixture.harness.deps, {
    environmentId: fixture.environmentId,
    parentThreadId,
    parentNotifications,
    projectId: fixture.projectId,
    providerId: "claude-code",
    status: "active",
    title: `Child ${index}`,
  });
  seedThreadRuntimeState(fixture.harness.deps, {
    environmentId: fixture.environmentId,
    inputText: "Do the thing",
    providerThreadId,
    threadId: child.id,
  });
  seedEvent(fixture.harness.deps, {
    environmentId: fixture.environmentId,
    providerThreadId,
    sequence: 3,
    threadId: child.id,
    type: "client/turn/requested",
    scope: threadScope(),
    data: {
      direction: "outbound",
      requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
      source: "tell",
      initiator: "system",
      senderThreadId: null,
      input: [{ type: "text", text: "Do the thing" }],
      target: { kind: "new-turn" },
      request: { method: "turn/start", params: {} },
      execution: {
        model: "claude-sonnet-5-5",
        serviceTier: "default",
        reasoningLevel: "medium",
        permissionMode: "full",
        source: "client/turn/requested",
      },
    },
  });
  seedTurnStarted(fixture.harness.deps, {
    environmentId: fixture.environmentId,
    providerThreadId,
    threadId: child.id,
    turnId: `turn-${index}`,
    sequence: 4,
  });
  return { child, providerThreadId, turnId: `turn-${index}` };
}

async function postEvents(
  fixture: Fixture,
  events: HostDaemonEventEnvelope[],
): Promise<void> {
  const response = await fixture.harness.app.request(
    "/internal/session/events",
    {
      method: "POST",
      headers: internalAuthHeaders(fixture.harness),
      body: JSON.stringify({
        sessionId: fixture.sessionId,
        eventGroups: groupHostDaemonEvents(events),
      }),
    },
  );
  expect(response.status).toBe(200);
}

function failChild(
  fixture: Fixture,
  seeded: ReturnType<typeof seedChild>,
): Promise<void> {
  const base = {
    threadId: seeded.child.id,
    providerThreadId: seeded.providerThreadId,
    scope: turnScope(seeded.turnId),
  };
  return postEvents(fixture, [
    {
      threadId: seeded.child.id,
      event: {
        ...base,
        type: "provider/error",
        message: "Provider error",
        detail: UNAUTHORIZED_DETAIL,
        errorInfo: {
          category: "unauthorized",
          providerCode: null,
          httpStatusCode: 401,
        },
      },
    },
    {
      threadId: seeded.child.id,
      event: { ...base, type: "turn/completed", status: "failed" },
    },
  ]);
}

function completeChild(
  fixture: Fixture,
  seeded: ReturnType<typeof seedChild>,
): Promise<void> {
  const base = {
    threadId: seeded.child.id,
    providerThreadId: seeded.providerThreadId,
    scope: turnScope(seeded.turnId),
  };
  return postEvents(fixture, [
    {
      threadId: seeded.child.id,
      event: { ...base, type: "turn/completed", status: "completed" },
    },
  ]);
}

async function holdInboxNotice(fixture: Fixture, parentThreadId: string) {
  const seeded = seedChild(fixture, parentThreadId, 1, "inbox");
  await completeChild(fixture, seeded);
  await waitFor(
    () =>
      listNativeParentNotices(fixture.harness.db, parentThreadId).length > 0,
    10_000,
  );
  return seeded;
}

function setParentTurn(
  fixture: Fixture,
  threadId: string,
  state: "idle" | "working",
): void {
  recordNativeTerminalActivity(fixture.harness.deps, {
    confirms: false,
    state,
    threadId,
  });
}

function expectHeldRows(
  fixture: Fixture,
  parentThreadId: string,
  childThreadId: string,
): void {
  const rows = listNativeParentNotices(fixture.harness.db, parentThreadId);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.childThreadIds).toEqual([childThreadId]);
  expect(rows[0]?.blockedSince).toBeNull();
  expect(rows[0]?.holdUntil ?? 0).toBeGreaterThan(Date.now());
}

function seedNativeChild(
  fixture: Fixture,
  parentThreadId: string,
  index: number,
) {
  const seeded = seedChild(fixture, parentThreadId, index);
  createNativeTerminalThread(fixture.harness.db, {
    threadId: seeded.child.id,
    providerId: "claude-code",
    nativeSessionId: `native-child-${index}`,
    initialPrompt: null,
    initialImages: [],
    model: null,
  });
  const terminal = createTerminalSession(fixture.harness.db, {
    cols: 80,
    rows: 24,
    daemonSessionId: fixture.sessionId,
    environmentId: fixture.environmentId,
    hostId: fixture.hostId,
    initialCwd: "/tmp/native-workspace",
    status: "running",
    threadId: seeded.child.id,
    title: "Claude Code",
  });
  setNativeTerminalThreadTerminal(fixture.harness.db, {
    terminalSessionId: terminal.id,
    threadId: seeded.child.id,
  });
  return seeded;
}

function askInChild(fixture: Fixture, threadId: string, questionId: string) {
  recordNativeTerminalActivity(fixture.harness.deps, {
    confirms: true,
    questions: [{ id: questionId, prompt: `Allow ${questionId}?` }],
    state: "waiting",
    threadId,
  });
}

function answerInChild(fixture: Fixture, threadId: string) {
  recordNativeTerminalActivity(fixture.harness.deps, {
    confirms: true,
    state: "working",
    threadId,
  });
}

async function waitForNoNoticeRows(fixture: Fixture, parentThreadId: string) {
  await waitFor(
    () =>
      listNativeParentNotices(fixture.harness.db, parentThreadId).length === 0,
    10_000,
  );
}

function passTime(fixture: Fixture, ms: number): void {
  vi.setSystemTime(Date.now() + ms);
  sweepNativeParentNotices(fixture.harness.deps);
}

async function waitForNoticeRow(fixture: Fixture, parentThreadId: string) {
  await waitFor(
    () =>
      listNativeParentNotices(fixture.harness.db, parentThreadId).length > 0,
    10_000,
  );
}

describe("permission prompt notices", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function promptFixture() {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    const { child } = seedNativeChild(fixture, thread.id, 7);
    return { child, fixture, thread, tui };
  }

  it("sends nothing for a prompt that closes within 60 seconds", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await sleep(2_000);
      expect(tui.inputs()).toEqual([]);
      expect(
        listNativeParentNotices(fixture.harness.db, thread.id),
      ).toHaveLength(1);
      passTime(fixture, 30_000);
      answerInChild(fixture, child.id);
      passTime(fixture, 60_000);
      await waitForNoNoticeRows(fixture, thread.id);
      await sleep(1_500);
      expect(tui.inputs()).toEqual([]);
      expect(listNativeParentNotices(fixture.harness.db, thread.id)).toEqual(
        [],
      );
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("sends exactly one notice for a prompt that stays open, not before 60 seconds", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, thread.id);
      passTime(fixture, 55_000);
      await sleep(1_000);
      expect(tui.inputs()).toEqual([]);
      await waitFor(() => tui.pastes().length > 0, 15_000);
      passTime(fixture, 300_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${child.id}`);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it.each(["busy parent", "rate cap"])(
    "sends nothing when the prompt closes while a %s delays the notice",
    async (delay) => {
      const { child, fixture, thread, tui } = await promptFixture();
      try {
        askInChild(fixture, child.id, "permission:Bash#1");
        await waitForNoticeRow(fixture, thread.id);
        if (delay === "busy parent") {
          setParentTurn(fixture, thread.id, "working");
        } else {
          recordNativeParentNoticeDelivery(fixture.harness.db, {
            deliveredAt: Date.now() + 61_000,
            parentThreadId: thread.id,
          });
        }
        passTime(fixture, 61_000);
        await sleep(1_500);
        expect(tui.inputs()).toEqual([]);
        expect(
          listNativeParentNotices(fixture.harness.db, thread.id),
        ).toHaveLength(1);
        answerInChild(fixture, child.id);
        if (delay === "busy parent") setParentTurn(fixture, thread.id, "idle");
        passTime(fixture, 61_000);
        await waitForNoNoticeRows(fixture, thread.id);
        await sleep(1_500);
        expect(tui.inputs()).toEqual([]);
        expect(listNativeParentNotices(fixture.harness.db, thread.id)).toEqual(
          [],
        );
      } finally {
        tui.stop();
      }
    },
    30_000,
  );

  it("does not paste when the prompt closes between the decision and the paste", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, thread.id);
      const terminalSessions = fixture.harness.deps.terminalSessions;
      const readTerminalOutput =
        terminalSessions.readTerminalOutput.bind(terminalSessions);
      const read = vi
        .spyOn(terminalSessions, "readTerminalOutput")
        .mockImplementationOnce(async (...args) => {
          answerInChild(fixture, child.id);
          return readTerminalOutput(...args);
        });
      passTime(fixture, 61_000);
      await waitFor(() => read.mock.calls.length > 0, 10_000);
      await waitForNoNoticeRows(fixture, thread.id);
      await sleep(4_000);
      expect(tui.inputs()).toEqual([]);
      expect(listNativeParentNotices(fixture.harness.db, thread.id)).toEqual(
        [],
      );
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("notifies about an ordinary user question without the delay", async () => {
    const { child, fixture, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "install-now");
      await waitFor(() => tui.pastes().length > 0, 10_000);
      expect(tui.pastes()[0]).toContain(`@thread:${child.id}`);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("releases a held inbox notice only once the permission prompt is due", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      const held = await holdInboxNotice(fixture, thread.id);
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitFor(
        () =>
          listNativeParentNotices(fixture.harness.db, thread.id).length === 2,
        10_000,
      );
      passTime(fixture, 30_000);
      await sleep(1_000);
      expect(tui.inputs()).toEqual([]);
      passTime(fixture, 31_000);
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${held.child.id}`);
      expect(tui.pastes()[0]).toContain(`@thread:${child.id}`);
    } finally {
      tui.stop();
    }
  }, 40_000);

  function restartDaemonUnder(fixture: Fixture, childThreadId: string) {
    fixture.harness.deps.pendingInteractions.interruptPendingInteractionsForThreadIds(
      {
        threadIds: [childThreadId],
        reason: DAEMON_RESTARTED_PENDING_INTERACTION_REASON,
      },
    );
  }

  it("sends one notice for a prompt revived after a daemon restart", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, thread.id);
      restartDaemonUnder(fixture, child.id);
      passTime(fixture, 61_000);
      await sleep(1_500);
      expect(tui.inputs()).toEqual([]);
      expect(
        listNativeParentNotices(fixture.harness.db, thread.id),
      ).toHaveLength(1);
      askInChild(fixture, child.id, "permission:Bash#1");
      passTime(fixture, 61_000);
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await waitFor(
        () =>
          listNativeParentNotices(fixture.harness.db, thread.id).length === 0,
        10_000,
      );
      passTime(fixture, 300_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${child.id}`);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("drops the notice of a prompt never revived after 10 minutes", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, thread.id);
      restartDaemonUnder(fixture, child.id);
      passTime(fixture, 9 * 60_000);
      await sleep(1_500);
      expect(
        listNativeParentNotices(fixture.harness.db, thread.id),
      ).toHaveLength(1);
      passTime(fixture, 61_000);
      await waitFor(
        () =>
          listNativeParentNotices(fixture.harness.db, thread.id).length === 0,
        10_000,
      );
      expect(tui.inputs()).toEqual([]);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("delivers another child's failure while a prompt is undecided", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, thread.id);
      restartDaemonUnder(fixture, child.id);
      passTime(fixture, 61_000);
      const failed = seedChild(fixture, thread.id, 2);
      await failChild(fixture, failed);
      await waitFor(() => tui.pastes().length > 0, 15_000);
      await waitFor(
        () =>
          listNativeParentNotices(fixture.harness.db, thread.id).length === 1,
        10_000,
      );
      expect(tui.pastes()[0]).toContain(`@thread:${failed.child.id}`);
      expect(tui.pastes()[0]).not.toContain(`@thread:${child.id}`);
      expect(
        listNativeParentNotices(fixture.harness.db, thread.id)[0]
          ?.childThreadIds,
      ).toEqual([child.id]);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("waits a minute before retrying a chat parent that refused the notice", async () => {
    const fixture = await createFixture();
    const parent = seedThread(fixture.harness.deps, {
      environmentId: fixture.environmentId,
      projectId: fixture.projectId,
      providerId: "claude-code",
      status: "idle",
    });
    const queue = vi
      .spyOn(parentMessages, "queueParentSystemMessage")
      .mockResolvedValue(false);
    enqueueNativeParentNotice(fixture.harness.deps, {
      holdWhileIdle: false,
      input: [{ type: "text", text: "Child 1 finished", mentions: [] }],
      message: {
        systemMessageKind: "child-completed",
        systemMessageSubject: null,
      },
      parentThreadId: parent.id,
    });
    try {
      await waitFor(() => queue.mock.calls.length > 0, 10_000);
      await sleep(5_000);
      expect(queue).toHaveBeenCalledTimes(1);
    } finally {
      queue.mockRestore();
    }
  }, 30_000);

  function seedChatParent(fixture: Fixture) {
    const parent = seedThread(fixture.harness.deps, {
      environmentId: fixture.environmentId,
      projectId: fixture.projectId,
      providerId: "claude-code",
      status: "active",
    });
    seedThreadRuntimeState(fixture.harness.deps, {
      environmentId: fixture.environmentId,
      inputText: "Coordinate",
      providerThreadId: "chat-parent",
      threadId: parent.id,
    });
    return parent;
  }

  it.each(["refuses", "throws"])(
    "keeps an open prompt's notice when queueing to the chat parent %s",
    async (failure) => {
      const fixture = await createFixture();
      const parent = seedChatParent(fixture);
      const { child } = seedNativeChild(fixture, parent.id, 7);
      const sent = vi.spyOn(parentMessages, "queueParentSystemMessage");
      if (failure === "refuses") sent.mockResolvedValueOnce(false);
      else sent.mockRejectedValueOnce(new Error("queue unavailable"));
      try {
        askInChild(fixture, child.id, "permission:Bash#1");
        await waitForNoticeRow(fixture, parent.id);
        passTime(fixture, 61_000);
        await waitFor(() => sent.mock.calls.length === 1, 10_000);
        await sleep(500);
        expect(
          listNativeParentNotices(fixture.harness.db, parent.id),
        ).toHaveLength(1);

        passTime(fixture, 61_000);
        await waitForNoNoticeRows(fixture, parent.id);
        expect(sent).toHaveBeenCalledTimes(2);
        await expect(sent.mock.results[1]?.value).resolves.toBe(true);
      } finally {
        sent.mockRestore();
      }
    },
    30_000,
  );

  it("sends the plain text of a stored notice it cannot read", async () => {
    const fixture = await createFixture();
    const parent = seedChatParent(fixture);
    insertNativeParentNotice(fixture.harness.db, {
      chatMessage: "{not json",
      childThreadIds: [],
      deliverAfter: null,
      holdUntil: null,
      interactionId: null,
      now: Date.now(),
      parentThreadId: parent.id,
      text: "Child 1 finished",
    });
    const sent = vi.spyOn(parentMessages, "queueParentSystemMessage");
    try {
      sweepNativeParentNotices(fixture.harness.deps);
      await waitForNoNoticeRows(fixture, parent.id);
      expect(JSON.stringify(sent.mock.calls[0]?.[1].input)).toContain(
        "Child 1 finished",
      );
    } finally {
      sent.mockRestore();
    }
  }, 30_000);

  it("waits quietly after the clock jumps back by more than a timer can hold", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, thread.id);
      passTime(fixture, -30 * 24 * 60 * 60_000);
      await sleep(1_000);
      const delays = timers.mock.calls.map((call) => call[1] ?? 0);
      expect(Math.max(...delays)).toBe(2_147_483_647);
    } finally {
      timers.mockRestore();
      tui.stop();
    }
  }, 30_000);

  it.each(["stays open", "closes"])(
    "keeps a prompt's notice out of the message queue while a plugin holds it, and the prompt %s",
    async (outcome) => {
      const { child, fixture, thread, tui } = await promptFixture();
      let decision: HookDecision = { action: "wait", reason: AT_LIMIT_REASON };
      const seen = installDispatchHook(() => decision);
      try {
        askInChild(fixture, child.id, "permission:Bash#1");
        await waitForNoticeRow(fixture, thread.id);
        passTime(fixture, 61_000);
        await waitFor(() => seen.length > 0, 10_000);
        await sleep(500);
        expect(listQueuedThreadMessages(fixture.harness.db, thread.id)).toEqual(
          [],
        );
        expect(
          listNativeParentNotices(fixture.harness.db, thread.id),
        ).toHaveLength(1);
        passTime(fixture, 20_000);
        await sleep(500);
        expect(seen).toHaveLength(1);

        if (outcome === "closes") answerInChild(fixture, child.id);
        decision = { action: "proceed" };
        passTime(fixture, 61_000);
        await waitForNoNoticeRows(fixture, thread.id);
        await sleep(500);
        expect(tui.pastes()).toHaveLength(outcome === "closes" ? 0 : 1);
      } finally {
        tui.stop();
      }
    },
    40_000,
  );

  it("keeps a prompt's notice out of the message queue while the parent has a question open", async () => {
    const { child, fixture, thread, tui } = await promptFixture();
    try {
      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, thread.id);
      const open = vi
        .spyOn(
          fixture.harness.deps.pendingInteractions,
          "hasTurnBoundPendingThreadInteraction",
        )
        .mockReturnValue(true);
      passTime(fixture, 61_000);
      await waitFor(() => open.mock.calls.length > 0, 10_000);
      await sleep(500);
      expect(listQueuedThreadMessages(fixture.harness.db, thread.id)).toEqual(
        [],
      );
      expect(
        listNativeParentNotices(fixture.harness.db, thread.id),
      ).toHaveLength(1);
      open.mockRestore();
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await waitForNoNoticeRows(fixture, thread.id);
      expect(tui.pastes()).toHaveLength(1);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it.each(["native_terminal_not_running", "native_terminal_input_occupied"])(
    "keeps an open prompt's notice through %s and sends it later",
    async (code) => {
      const { child, fixture, thread, tui } = await promptFixture();
      const send = vi
        .spyOn(nativeTerminalThreads, "sendNativeTerminalMessage")
        .mockRejectedValue(new ApiError(409, code, "Refused"));
      try {
        askInChild(fixture, child.id, "permission:Bash#1");
        await waitForNoticeRow(fixture, thread.id);
        passTime(fixture, 61_000);
        await waitFor(() => send.mock.calls.length > 0, 10_000);
        await sleep(200);
        const before = send.mock.calls.length;
        passTime(fixture, 11 * 60_000);
        await waitFor(() => send.mock.calls.length > before, 10_000);
        await sleep(200);
        expect(
          listNativeParentNotices(fixture.harness.db, thread.id),
        ).toHaveLength(1);

        send.mockRestore();
        passTime(fixture, 61_000);
        await waitFor(() => tui.pastes().length > 0, 10_000);
        await waitForNoNoticeRows(fixture, thread.id);
        expect(tui.pastes()).toHaveLength(1);
      } finally {
        send.mockRestore();
        tui.stop();
      }
    },
    40_000,
  );

  it.each(["stays open", "closes"])(
    "tells a chat parent about a prompt that %s",
    async (outcome) => {
      const fixture = await createFixture();
      const parent = seedThread(fixture.harness.deps, {
        environmentId: fixture.environmentId,
        projectId: fixture.projectId,
        providerId: "claude-code",
        status: "active",
      });
      seedThreadRuntimeState(fixture.harness.deps, {
        environmentId: fixture.environmentId,
        inputText: "Coordinate",
        providerThreadId: "chat-parent",
        threadId: parent.id,
      });
      const { child } = seedNativeChild(fixture, parent.id, 7);
      const sent = vi.spyOn(parentMessages, "queueParentSystemMessage");

      askInChild(fixture, child.id, "permission:Bash#1");
      await waitForNoticeRow(fixture, parent.id);
      passTime(fixture, 30_000);
      await sleep(500);
      expect(sent).not.toHaveBeenCalled();
      if (outcome === "closes") answerInChild(fixture, child.id);
      passTime(fixture, 31_000);
      await waitFor(
        () =>
          sent.mock.calls.length === (outcome === "closes" ? 0 : 1) &&
          listNativeParentNotices(fixture.harness.db, parent.id).length === 0,
        10_000,
      );
      await sleep(1_500);
      passTime(fixture, 300_000);
      await sleep(500);

      expect(sent).toHaveBeenCalledTimes(outcome === "closes" ? 0 : 1);
      expect(listNativeParentNotices(fixture.harness.db, parent.id)).toEqual(
        [],
      );
    },
    30_000,
  );
});

describe("child notices for a native terminal parent", () => {
  it("delivers exactly one notice when a child fails", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const seeded = seedChild(fixture, thread.id, 1);
      await failChild(fixture, seeded);
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await sleep(1_000);
      const [notice, ...rest] = tui.pastes();
      expect(rest).toEqual([]);
      expect(notice?.startsWith("[bb notice]")).toBe(true);
      expect(notice).toContain(`@thread:${seeded.child.id}`);
      expect(notice).toContain("failed");
      expect(notice).toContain(UNAUTHORIZED_DETAIL);
      expect(notice).toMatch(NOTICE_TAIL);
      expect(tui.inputs().filter((input) => input === "\r")).toHaveLength(1);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("delivers exactly one notice when a child completes", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const seeded = seedChild(fixture, thread.id, 1);
      await completeChild(fixture, seeded);
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await sleep(1_000);
      const [notice, ...rest] = tui.pastes();
      expect(rest).toEqual([]);
      expect(notice?.startsWith("[bb notice]")).toBe(true);
      expect(notice).toContain(`@thread:${seeded.child.id} completed`);
      expect(notice).toMatch(NOTICE_TAIL);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("holds a notice until the parent's turn ends and sends nothing meanwhile", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      recordNativeTerminalActivity(fixture.harness.deps, {
        confirms: false,
        state: "working",
        threadId: thread.id,
      });
      expect(getThread(fixture.harness.db, thread.id)?.status).toBe("active");
      const seeded = seedChild(fixture, thread.id, 1);
      await failChild(fixture, seeded);
      await sleep(5_500);
      expect(tui.inputs()).toEqual([]);
      recordNativeTerminalActivity(fixture.harness.deps, {
        confirms: false,
        state: "idle",
        threadId: thread.id,
      });
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("holds a finished inbox child's notice while the parent is idle", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const seeded = seedChild(fixture, thread.id, 1, "inbox");
      await completeChild(fixture, seeded);
      await waitFor(
        () =>
          tui.pastes().length > 0 ||
          listNativeParentNotices(fixture.harness.db, thread.id).length > 0,
        10_000,
      );
      await sleep(5_000);
      sweepNativeParentNotices(fixture.harness.deps);
      await sleep(500);
      expect(tui.inputs()).toEqual([]);
      expectHeldRows(fixture, thread.id, seeded.child.id);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("delivers a held notice once when the parent's next turn starts", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const seeded = await holdInboxNotice(fixture, thread.id);
      await sleep(1_000);
      expect(tui.inputs()).toEqual([]);
      expectHeldRows(fixture, thread.id, seeded.child.id);
      setParentTurn(fixture, thread.id, "working");
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await waitForNoNoticeRows(fixture, thread.id);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id} completed`);
      expect(listNativeParentNotices(fixture.harness.db, thread.id)).toEqual(
        [],
      );
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("delivers a held notice through the sweep when the turn start was not reported", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const seeded = await holdInboxNotice(fixture, thread.id);
      await sleep(500);
      expectHeldRows(fixture, thread.id, seeded.child.id);
      fixture.harness.db
        .update(threads)
        .set({ status: "active" })
        .where(eq(threads.id, thread.id))
        .run();
      sweepNativeParentNotices(fixture.harness.deps);
      await waitFor(() => tui.pastes().length > 0, 10_000);
      expect(tui.pastes()).toHaveLength(1);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("delivers a held notice to an idle parent when the hold limit is reached", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const seeded = await holdInboxNotice(fixture, thread.id);
      await sleep(500);
      expect(tui.inputs()).toEqual([]);
      expectHeldRows(fixture, thread.id, seeded.child.id);
      fixture.harness.db.$client
        .prepare("UPDATE fork_native_parent_notices SET hold_until = ?")
        .run(Date.now() + 1_500);
      sweepNativeParentNotices(fixture.harness.deps);
      await sleep(500);
      expect(tui.inputs()).toEqual([]);
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await sleep(500);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
      expect(getThread(fixture.harness.db, thread.id)).not.toBeNull();
    } finally {
      tui.stop();
    }
  }, 30_000);

  it.each(["failed child", "blocked child"])(
    "sends the held notice in one paste with the notice of a %s",
    async (kind) => {
      const fixture = await createFixture();
      const { open, thread } = await openRunningClaudeParent(fixture);
      const tui = startFakeClaudeTui(
        fixture,
        open.terminalId,
        EMPTY_PROMPT_SCREEN,
      );
      try {
        const held = await holdInboxNotice(fixture, thread.id);
        await sleep(500);
        expect(tui.inputs()).toEqual([]);
        expectHeldRows(fixture, thread.id, held.child.id);
        const urgent = seedChild(fixture, thread.id, 2, "inbox");
        if (kind === "failed child") {
          await failChild(fixture, urgent);
        } else {
          requestChildThreadNeedsAttentionNotification(fixture.harness.deps, {
            blockerSummary: "Blocked on command approval",
            childThreadId: urgent.child.id,
          });
        }
        await waitFor(() => tui.pastes().length > 0, 20_000);
        await sleep(1_000);
        expect(tui.pastes()).toHaveLength(1);
        expect(tui.pastes()[0]).toContain(`@thread:${held.child.id}`);
        expect(tui.pastes()[0]).toContain(`@thread:${urgent.child.id}`);
      } finally {
        tui.stop();
      }
    },
    40_000,
  );

  it("keeps a held notice while the input box is occupied during a live turn", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      setParentTurn(fixture, thread.id, "working");
      tui.draw(TYPED_PROMPT_SCREEN);
      const seeded = await holdInboxNotice(fixture, thread.id);
      await sleep(4_500);
      expect(tui.inputs()).toEqual([]);
      const [row, ...others] = listNativeParentNotices(
        fixture.harness.db,
        thread.id,
      );
      expect(others).toEqual([]);
      expect(row?.childThreadIds).toEqual([seeded.child.id]);
      expect(row?.blockedSince).toEqual(expect.any(Number));
      expect(row?.holdUntil ?? 0).toBeGreaterThan(Date.now());
      tui.draw("\u001b[3;1H\u001b[2K\u276f ");
      await waitFor(() => tui.pastes().length > 0, 10_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("does not paste a held notice when the turn ends before the paste", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const seeded = await holdInboxNotice(fixture, thread.id);
      await sleep(500);
      const terminalSessions = fixture.harness.deps.terminalSessions;
      const readTerminalOutput =
        terminalSessions.readTerminalOutput.bind(terminalSessions);
      const read = vi
        .spyOn(terminalSessions, "readTerminalOutput")
        .mockImplementationOnce(async (...args) => {
          setParentTurn(fixture, thread.id, "idle");
          return readTerminalOutput(...args);
        });
      setParentTurn(fixture, thread.id, "working");
      await waitFor(() => read.mock.calls.length > 0, 10_000);
      await sleep(4_000);
      expect(getThread(fixture.harness.db, thread.id)?.status).toBe("idle");
      expect(tui.inputs()).toEqual([]);
      expectHeldRows(fixture, thread.id, seeded.child.id);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("never writes into an input box that holds the owner's unsent text", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      tui.draw(TYPED_PROMPT_SCREEN);
      const seeded = seedChild(fixture, thread.id, 1);
      await failChild(fixture, seeded);
      await sleep(6_000);
      expect(tui.inputs()).toEqual([]);
      tui.draw("\u001b[3;1H\u001b[2K❯ ");
      await waitFor(() => tui.pastes().length > 0, 10_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
    } finally {
      tui.stop();
    }
  }, 30_000);

  it.each([
    ["Claude draft, cursor at its start", "❯ half a thought", 3],
    ["Claude draft, cursor in its middle", "❯ half a thought", 9],
    [
      "Codex-shaped draft, cursor at its start",
      "\u001b[1m›\u001b[22m half a thought",
      3,
    ],
  ])(
    "sends no paste and no Enter into a %s",
    async (_label, promptRow, cursorColumn) => {
      const fixture = await createFixture();
      const { open, thread } = await openRunningClaudeParent(fixture);
      const tui = startFakeClaudeTui(
        fixture,
        open.terminalId,
        EMPTY_PROMPT_SCREEN,
      );
      try {
        tui.draw(`\u001b[3;1H\u001b[2K${promptRow}\u001b[3;${cursorColumn}H`);
        const seeded = seedChild(fixture, thread.id, 1);
        await failChild(fixture, seeded);
        await sleep(6_000);
        expect(tui.inputs()).toEqual([]);
        tui.draw("\u001b[3;1H\u001b[2K❯ ");
        await waitFor(() => tui.pastes().length > 0, 10_000);
        expect(tui.pastes()).toHaveLength(1);
        expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
      } finally {
        tui.stop();
      }
    },
    30_000,
  );

  it.each([
    ["Claude-layout draft of typed spaces, cursor at its start", "❯    ", 3],
    ["Claude-layout draft of typed spaces, cursor at its end", "❯    ", 6],
    [
      "Codex-shaped draft of typed spaces that Codex does not write into cells",
      "\u001b[1m›\u001b[22m",
      6,
    ],
  ])(
    "sends no paste and no Enter into a %s",
    async (_label, promptRow, cursorColumn) => {
      const fixture = await createFixture();
      const { open, thread } = await openRunningClaudeParent(fixture);
      const tui = startFakeClaudeTui(
        fixture,
        open.terminalId,
        EMPTY_PROMPT_SCREEN,
      );
      try {
        tui.draw(`\u001b[3;1H\u001b[2K${promptRow}\u001b[3;${cursorColumn}H`);
        const seeded = seedChild(fixture, thread.id, 1);
        await failChild(fixture, seeded);
        await sleep(6_000);
        expect(tui.inputs()).toEqual([]);
        tui.draw("\u001b[3;1H\u001b[2K❯ \u001b[3;3H");
        await waitFor(() => tui.pastes().length > 0, 10_000);
        expect(tui.pastes()).toHaveLength(1);
        expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
      } finally {
        tui.stop();
      }
    },
    30_000,
  );

  it("delivers into a Codex-shaped idle prompt whose placeholder is dim", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      tui.draw(
        "\u001b[2J\u001b[1;1H• done\u001b[3;1H\u001b[1m›\u001b[22m \u001b[2mAsk Codex to do anything\u001b[22m\u001b[5;1H  GPT Ready\u001b[3;3H",
      );
      const seeded = seedChild(fixture, thread.id, 1);
      await failChild(fixture, seeded);
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("batches children that fail together into one delivery naming all of them", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const children = [1, 2, 3, 4].map((index) =>
        seedChild(fixture, thread.id, index),
      );
      for (const seeded of children) await failChild(fixture, seeded);
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      for (const seeded of children) {
        expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id}`);
      }
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("holds later failures for 60 seconds, then delivers them together", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      const first = seedChild(fixture, thread.id, 1);
      await failChild(fixture, first);
      await waitFor(() => tui.pastes().length === 1, 8_000);
      const deliveredAt = Date.now();
      const later = [2, 3, 4].map((index) =>
        seedChild(fixture, thread.id, index),
      );
      for (const seeded of later) {
        await failChild(fixture, seeded);
        await sleep(2_600);
      }
      expect(tui.pastes()).toHaveLength(1);
      await waitFor(() => tui.pastes().length === 2, 75_000);
      expect(Date.now() - deliveredAt).toBeGreaterThanOrEqual(59_000);
      await sleep(2_000);
      expect(tui.pastes()).toHaveLength(2);
      const second = tui.pastes()[1] ?? "";
      for (const seeded of later) {
        expect(second).toContain(`@thread:${seeded.child.id}`);
      }
      expect(second).not.toContain(`@thread:${first.child.id}`);
    } finally {
      tui.stop();
    }
  }, 120_000);

  it("drops the notice without throwing when the parent's CLI is not running", async () => {
    const fixture = await createFixture();
    const parent = seedThread(fixture.harness.deps, {
      environmentId: fixture.environmentId,
      projectId: fixture.projectId,
      providerId: "claude-code",
      status: "idle",
    });
    createNativeTerminalThread(fixture.harness.db, {
      threadId: parent.id,
      providerId: "claude-code",
      nativeSessionId: "native-session",
      initialPrompt: null,
      initialImages: [],
      model: null,
    });
    const warn = vi.spyOn(fixture.harness.deps.logger, "warn");
    const seeded = seedChild(fixture, parent.id, 1);
    await failChild(fixture, seeded);
    try {
      await waitFor(
        () =>
          warn.mock.calls.some((call) =>
            String(call[1]).includes("native parent is not running"),
          ),
        8_000,
      );
    } catch (error) {
      throw new Error(
        `${String(error)}; warn calls: ${JSON.stringify(warn.mock.calls.map((call) => `${String(call[1])} ${String((call[0] as { err?: unknown }).err)}`))}`,
      );
    }
    await sleep(500);
    expect(
      fixture.socket.sentMessages.filter((message) =>
        message.includes("terminal.input"),
      ),
    ).toEqual([]);
  }, 30_000);

  it("gives a held notice to the chat parent once when the parent leaves native mode", async () => {
    const fixture = await createFixture();
    const { thread } = await openRunningClaudeParent(fixture);
    const seeded = await holdInboxNotice(fixture, thread.id);
    await sleep(500);
    expectHeldRows(fixture, thread.id, seeded.child.id);

    seedThreadRuntimeState(fixture.harness.deps, {
      environmentId: fixture.environmentId,
      inputText: "Coordinate",
      providerThreadId: "parent-chat-session",
      threadId: thread.id,
    });
    deleteNativeTerminalThread(fixture.harness.db, thread.id);
    sweepNativeParentNotices(fixture.harness.deps);
    await waitFor(
      () => listNativeParentNotices(fixture.harness.db, thread.id).length === 0,
      5_000,
    );
    sweepNativeParentNotices(fixture.harness.deps);
    await waitFor(
      () => listQueuedThreadMessages(fixture.harness.db, thread.id).length > 0,
      10_000,
    );
    await sleep(1_000);

    const queued = listQueuedThreadMessages(fixture.harness.db, thread.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toContain(`@thread:${seeded.child.id}`);
    expect(queued[0]?.content).toContain('"kind":"thread"');
    expect(JSON.parse(queued[0]?.systemNotice ?? "null")).toMatchObject({
      kind: "child-completed",
    });
    expect(queued[0]?.waitingOn).toBe(
      JSON.stringify(QUEUED_MESSAGE_INBOX_WAITING_ON),
    );
    expect(queued[0]?.sendAt ?? 0).toBeGreaterThan(Date.now());
  }, 30_000);

  it("keeps a held notice when a failure cannot reach a CLI that is not running", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const setTerminalStatus = (status: "exited" | "running") => {
      fixture.harness.db.$client
        .prepare("UPDATE terminal_sessions SET status = ? WHERE id = ?")
        .run(status, open.terminalId);
    };
    const held = await holdInboxNotice(fixture, thread.id);
    await sleep(500);
    setTerminalStatus("exited");
    const warn = vi.spyOn(fixture.harness.deps.logger, "warn");
    const notRunningWarnings = () =>
      warn.mock.calls.filter((call) =>
        String(call[1]).includes("native parent is not running"),
      ).length;
    const failed = seedChild(fixture, thread.id, 2);
    await failChild(fixture, failed);
    await waitFor(() => notRunningWarnings() > 0, 10_000);
    await waitFor(() => notRunningWarnings() > 0, 10_000);
    await sleep(7_000);
    expect(notRunningWarnings()).toBe(1);
    expectHeldRows(fixture, thread.id, held.child.id);

    setTerminalStatus("running");
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      setParentTurn(fixture, thread.id, "working");
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await waitForNoNoticeRows(fixture, thread.id);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${held.child.id} completed`);
      expect(tui.pastes()[0]).not.toContain(`@thread:${failed.child.id}`);
      expect(listNativeParentNotices(fixture.harness.db, thread.id)).toEqual(
        [],
      );
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("holds a notice while the parent has a question open, even when the parent reads idle, and delivers it once after the question closes", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      recordNativeTerminalActivity(fixture.harness.deps, {
        confirms: true,
        questions: [{ id: "install-now", prompt: "Install now?" }],
        state: "waiting",
        threadId: thread.id,
      });
      fixture.harness.db
        .update(threads)
        .set({ status: "idle" })
        .where(eq(threads.id, thread.id))
        .run();
      enqueueNativeParentNotice(fixture.harness.deps, {
        holdWhileIdle: false,
        input: [{ type: "text", text: "Child 1 finished", mentions: [] }],
        message: {
          systemMessageKind: "child-completed",
          systemMessageSubject: null,
        },
        parentThreadId: thread.id,
      });
      await sleep(5_500);
      expect(tui.inputs()).toEqual([]);
      expect(
        fixture.harness.deps.pendingInteractions.listPendingThreadInteractions(
          thread.id,
        ),
      ).toHaveLength(1);

      recordNativeTerminalActivity(fixture.harness.deps, {
        confirms: true,
        state: "idle",
        threadId: thread.id,
      });
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await waitForNoNoticeRows(fixture, thread.id);
      await sleep(1_000);
      const [notice, ...rest] = tui.pastes();
      expect(rest).toEqual([]);
      expect(notice).toContain("Child 1 finished");
      expect(tui.inputs().filter((input) => input === "\r")).toHaveLength(1);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("holds a notice when a question opens after admission but before the paste, and delivers it once after the question closes", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    const terminalSessions = fixture.harness.deps.terminalSessions;
    const readTerminalOutput =
      terminalSessions.readTerminalOutput.bind(terminalSessions);
    vi.spyOn(terminalSessions, "readTerminalOutput").mockImplementationOnce(
      async (...args) => {
        recordNativeTerminalActivity(fixture.harness.deps, {
          confirms: true,
          questions: [{ id: "install-now", prompt: "Install now?" }],
          state: "waiting",
          threadId: thread.id,
        });
        return readTerminalOutput(...args);
      },
    );
    try {
      enqueueNativeParentNotice(fixture.harness.deps, {
        holdWhileIdle: false,
        input: [{ type: "text", text: "Child 1 finished", mentions: [] }],
        message: {
          systemMessageKind: "child-completed",
          systemMessageSubject: null,
        },
        parentThreadId: thread.id,
      });
      await sleep(5_500);
      expect(tui.inputs()).toEqual([]);
      expect(
        fixture.harness.deps.pendingInteractions.listPendingThreadInteractions(
          thread.id,
        ),
      ).toHaveLength(1);

      recordNativeTerminalActivity(fixture.harness.deps, {
        confirms: true,
        state: "idle",
        threadId: thread.id,
      });
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await waitForNoNoticeRows(fixture, thread.id);
      await sleep(1_000);
      const [notice, ...rest] = tui.pastes();
      expect(rest).toEqual([]);
      expect(notice).toContain("Child 1 finished");
      expect(tui.inputs().filter((input) => input === "\r")).toHaveLength(1);
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("holds a notice to an idle parent at the concurrency limit, then delivers it once", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    let decision: HookDecision = { action: "wait", reason: AT_LIMIT_REASON };
    installDispatchHook(() => decision);
    try {
      enqueueNativeParentNotice(fixture.harness.deps, {
        holdWhileIdle: false,
        input: [{ type: "text", text: "Child 1 finished", mentions: [] }],
        message: {
          systemMessageKind: "child-completed",
          systemMessageSubject: null,
        },
        parentThreadId: thread.id,
      });
      await waitFor(
        () =>
          listQueuedThreadMessages(fixture.harness.db, thread.id).length > 0 ||
          tui.pastes().length > 0,
        10_000,
      );
      await waitFor(
        () =>
          listNativeParentNotices(fixture.harness.db, thread.id).length === 0,
        10_000,
      );
      await sleep(500);
      expect(tui.inputs()).toEqual([]);
      const rows = listQueuedThreadMessages(fixture.harness.db, thread.id);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0]?.waitingOn)).toContain(AT_LIMIT_REASON);
      expect(listNativeParentNotices(fixture.harness.db, thread.id)).toEqual(
        [],
      );

      decision = { action: "proceed" };
      await runQueuedMessageDispatch(fixture.harness.deps, {
        kind: "plugin-recheck",
      });
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await waitForNoNoticeRows(fixture, thread.id);
      await sleep(500);
      const [notice, ...rest] = tui.pastes();
      expect(rest).toEqual([]);
      expect(notice?.startsWith("[bb notice]")).toBe(true);
      expect(notice).toContain("Child 1 finished");
      expect(tui.inputs().filter((input) => input === "\r")).toHaveLength(1);
      expect(listQueuedThreadMessages(fixture.harness.db, thread.id)).toEqual(
        [],
      );
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("leaves a notice to a busy parent outside the concurrency limit", async () => {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    const seen = installDispatchHook(() => ({
      action: "wait",
      reason: AT_LIMIT_REASON,
    }));
    try {
      recordNativeTerminalActivity(fixture.harness.deps, {
        confirms: false,
        state: "working",
        threadId: thread.id,
      });
      expect(getThread(fixture.harness.db, thread.id)?.status).toBe("active");
      enqueueNativeParentNotice(fixture.harness.deps, {
        holdWhileIdle: false,
        input: [{ type: "text", text: "Child 2 finished", mentions: [] }],
        message: {
          systemMessageKind: "child-completed",
          systemMessageSubject: null,
        },
        parentThreadId: thread.id,
      });
      await sleep(1_000);
      expect(seen).toEqual([]);
      expect(listQueuedThreadMessages(fixture.harness.db, thread.id)).toEqual(
        [],
      );
      expect(tui.inputs()).toEqual([]);
      expect(
        listNativeParentNotices(fixture.harness.db, thread.id),
      ).toHaveLength(1);
    } finally {
      tui.stop();
    }
  }, 30_000);
});

describe("child notices survive a server restart", () => {
  function enqueueAsPreviousServer(
    fixture: Fixture,
    parentThreadId: string,
    text: string,
  ): void {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      enqueueNativeParentNotice(fixture.harness.deps, {
        holdWhileIdle: false,
        input: [{ type: "text", text, mentions: [] }],
        message: {
          systemMessageKind: "child-completed",
          systemMessageSubject: null,
        },
        parentThreadId,
      });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }

  function runSweeps(fixture: Fixture): Promise<void> {
    return runPeriodicSweeps({
      ...fixture.harness.deps,
      pluginSchedules: fixture.harness.pluginService,
      plugins: fixture.harness.pluginService,
    });
  }

  async function restartServer(fixture: Fixture): Promise<Fixture> {
    const harness = await createTestAppHarness({ db: fixture.harness.db });
    harnesses.push(harness);
    const sentMessages: string[] = [];
    const socket: FakeDaemonSocket = {
      close: vi.fn(),
      send: vi.fn((data: string) => {
        sentMessages.push(data);
      }),
      sentMessages,
    };
    harness.hub.registerDaemon(fixture.sessionId, fixture.hostId, socket);
    return { ...fixture, harness, socket };
  }

  it("redelivers a notice queued before the restart exactly once", async () => {
    const before = await createFixture();
    const { open, thread } = await openRunningClaudeParent(before);
    enqueueAsPreviousServer(
      before,
      thread.id,
      "@thread:thr_child failed.\n\nError details:\n- @thread:thr_child: out of credit",
    );
    expect(listNativeParentNotices(before.harness.db, thread.id)).toHaveLength(
      1,
    );
    await sleep(300);
    expect(before.socket.sentMessages.join("")).not.toContain("terminal.input");

    const after = await restartServer(before);
    const tui = startFakeClaudeTui(after, open.terminalId, EMPTY_PROMPT_SCREEN);
    try {
      await runSweeps(after);
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await runSweeps(after);
      await sleep(1_500);
      await runSweeps(after);
      await waitForNoNoticeRows(after, thread.id);
      await sleep(500);
      const [notice, ...rest] = tui.pastes();
      expect(rest).toEqual([]);
      expect(notice?.startsWith("[bb notice]")).toBe(true);
      expect(notice).toContain("out of credit");
      expect(notice).toMatch(NOTICE_TAIL);
      expect(tui.inputs().filter((input) => input === "\r")).toHaveLength(1);
      expect(listNativeParentNotices(after.harness.db, thread.id)).toEqual([]);
      expect(
        getNativeParentNoticeDeliveredAt(after.harness.db, thread.id),
      ).not.toBeNull();
      expect(before.socket.sentMessages.join("")).not.toContain(
        "terminal.input",
      );
    } finally {
      tui.stop();
    }
  }, 60_000);

  it("delivers the held row of a failed batch exactly once after a restart", async () => {
    const before = await createFixture();
    const { open, thread } = await openRunningClaudeParent(before);
    const failing = vi
      .spyOn(nativeTerminalThreads, "sendNativeTerminalMessage")
      .mockRejectedValue(new Error("The paste failed"));
    try {
      for (const text of ["Held one", "Urgent two"]) {
        enqueueNativeParentNotice(before.harness.deps, {
          holdWhileIdle: text === "Held one",
          input: [{ type: "text", text, mentions: [] }],
          message: {
            systemMessageKind: "child-completed",
            systemMessageSubject: null,
          },
          parentThreadId: thread.id,
        });
      }
      await waitFor(
        () =>
          listNativeParentNotices(before.harness.db, thread.id).length === 1,
        10_000,
      );
    } finally {
      failing.mockRestore();
    }

    const after = await restartServer(before);
    const tui = startFakeClaudeTui(after, open.terminalId, EMPTY_PROMPT_SCREEN);
    try {
      expect(
        listNativeParentNotices(after.harness.db, thread.id).map(
          (row) => row.text,
        ),
      ).toEqual(["Held one"]);
      setParentTurn(after, thread.id, "working");
      await runSweeps(after);
      await waitForNoNoticeRows(after, thread.id);
      await runSweeps(after);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain("Held one");
      expect(tui.pastes()[0]).not.toContain("Urgent two");
    } finally {
      tui.stop();
    }
  }, 60_000);

  it("never re-sends a held notice that a crashed server pasted before deleting its row", async () => {
    const before = await createFixture();
    const { open, thread } = await openRunningClaudeParent(before);
    const tui = startFakeClaudeTui(
      before,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    let decision: HookDecision = { action: "wait", reason: AT_LIMIT_REASON };
    installDispatchHook(() => decision);
    try {
      enqueueNativeParentNotice(before.harness.deps, {
        holdWhileIdle: false,
        input: [{ type: "text", text: "Child 3 finished", mentions: [] }],
        message: {
          systemMessageKind: "child-completed",
          systemMessageSubject: null,
        },
        parentThreadId: thread.id,
      });
      await waitFor(
        () => listQueuedThreadMessages(before.harness.db, thread.id).length > 0,
        10_000,
      );
      before.harness.db.$client.exec(`
        CREATE TRIGGER fault_claimed_queue_delete BEFORE DELETE ON queued_thread_messages
          WHEN OLD.state = 'claimed'
          BEGIN SELECT RAISE(ABORT, 'simulated crash after the paste'); END;
        CREATE TRIGGER fault_claimed_queue_update BEFORE UPDATE ON queued_thread_messages
          WHEN OLD.state = 'claimed'
          BEGIN SELECT RAISE(ABORT, 'simulated crash after the paste'); END;
      `);
      decision = { action: "proceed" };
      await runQueuedMessageDispatch(before.harness.deps, {
        kind: "plugin-recheck",
      });
      await sleep(300);
      before.harness.db.$client.exec(`
        DROP TRIGGER fault_claimed_queue_delete;
        DROP TRIGGER fault_claimed_queue_update;
      `);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain("Child 3 finished");
      expect(tui.inputs().filter((input) => input === "\r")).toHaveLength(1);
    } finally {
      tui.stop();
    }

    const after = await restartServer(before);
    const afterTui = startFakeClaudeTui(
      after,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    try {
      await runStartupRecoverySweep(after.harness.deps);
      await runQueuedMessageDispatch(after.harness.deps, {
        kind: "plugin-recheck",
      });
      await runSweeps(after);
      await sleep(1_500);
      await runQueuedMessageDispatch(after.harness.deps, {
        kind: "plugin-recheck",
      });
      await runSweeps(after);
      await waitForNoNoticeRows(after, thread.id);
      await sleep(500);

      expect(afterTui.inputs()).toEqual([]);
      const rows = listQueuedThreadMessages(after.harness.db, thread.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        state: "failed_exhausted",
        failureReason:
          "Delivery uncertain after a restart: send again or delete",
      });
      expect(listNativeParentNotices(after.harness.db, thread.id)).toEqual([]);
    } finally {
      afterTui.stop();
    }
  }, 60_000);

  it("keeps a held notice across the restart until the parent is idle", async () => {
    const before = await createFixture();
    const { open, thread } = await openRunningClaudeParent(before);
    recordNativeTerminalActivity(before.harness.deps, {
      confirms: false,
      state: "working",
      threadId: thread.id,
    });
    enqueueAsPreviousServer(before, thread.id, "@thread:thr_child completed.");

    const after = await restartServer(before);
    const tui = startFakeClaudeTui(after, open.terminalId, EMPTY_PROMPT_SCREEN);
    try {
      await runSweeps(after);
      await sleep(4_500);
      expect(tui.inputs()).toEqual([]);
      expect(listNativeParentNotices(after.harness.db, thread.id)).toHaveLength(
        1,
      );
      recordNativeTerminalActivity(after.harness.deps, {
        confirms: false,
        state: "idle",
        threadId: thread.id,
      });
      await waitFor(() => tui.pastes().length > 0, 20_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain("@thread:thr_child completed.");
    } finally {
      tui.stop();
    }
  }, 60_000);

  it("keeps a held notice across a restart and delivers it with the next turn", async () => {
    const before = await createFixture();
    const { open, thread } = await openRunningClaudeParent(before);
    const seeded = await holdInboxNotice(before, thread.id);
    await sleep(500);
    expectHeldRows(before, thread.id, seeded.child.id);

    const after = await restartServer(before);
    const tui = startFakeClaudeTui(after, open.terminalId, EMPTY_PROMPT_SCREEN);
    try {
      expectHeldRows(after, thread.id, seeded.child.id);
      setParentTurn(after, thread.id, "working");
      await waitFor(() => tui.pastes().length > 0, 10_000);
      await sleep(1_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain(`@thread:${seeded.child.id} completed`);
    } finally {
      tui.stop();
    }
  }, 60_000);

  it.each(["stays open", "closes"])(
    "keeps the 60 second delay across a restart for a prompt that %s",
    async (outcome) => {
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      try {
        const before = await createFixture();
        const { open, thread } = await openRunningClaudeParent(before);
        const { child } = seedNativeChild(before, thread.id, 7);
        askInChild(before, child.id, "permission:Bash#1");
        await waitForNoticeRow(before, thread.id);

        const after = await restartServer(before);
        const tui = startFakeClaudeTui(
          after,
          open.terminalId,
          EMPTY_PROMPT_SCREEN,
        );
        try {
          passTime(after, 30_000);
          await sleep(1_000);
          expect(tui.inputs()).toEqual([]);
          if (outcome === "closes") answerInChild(after, child.id);
          passTime(after, 31_000);
          await sleep(3_000);
          passTime(after, 300_000);
          await waitForNoNoticeRows(after, thread.id);
          await sleep(1_000);
          expect(tui.pastes()).toHaveLength(outcome === "closes" ? 0 : 1);
          expect(listNativeParentNotices(after.harness.db, thread.id)).toEqual(
            [],
          );
        } finally {
          tui.stop();
        }
      } finally {
        vi.useRealTimers();
      }
    },
    60_000,
  );

  it("drops notices of a parent that was archived while the server was down", async () => {
    const before = await createFixture();
    const { open, thread } = await openRunningClaudeParent(before);
    enqueueAsPreviousServer(before, thread.id, "@thread:thr_child failed.");
    before.harness.db.$client
      .prepare("UPDATE threads SET archived_at = ? WHERE id = ?")
      .run(Date.now(), thread.id);

    const after = await restartServer(before);
    const tui = startFakeClaudeTui(after, open.terminalId, EMPTY_PROMPT_SCREEN);
    try {
      await runSweeps(after);
      await waitFor(
        () => listNativeParentNotices(after.harness.db, thread.id).length === 0,
        10_000,
      );
      await sleep(500);
      expect(tui.inputs()).toEqual([]);
    } finally {
      tui.stop();
    }
  }, 30_000);
});

describe("inbox notices when delivery to the native parent fails", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const FAILURES = [
    {
      name: "another error",
      create: () => new Error("The paste failed"),
    },
    {
      name: "a CLI that is not running",
      create: () =>
        new ApiError(409, "native_terminal_not_running", "Not running"),
    },
    {
      name: "an occupied input box",
      create: () =>
        new ApiError(409, "native_terminal_input_occupied", "Occupied"),
    },
  ];

  async function failingParent() {
    const fixture = await createFixture();
    const { open, thread } = await openRunningClaudeParent(fixture);
    const tui = startFakeClaudeTui(
      fixture,
      open.terminalId,
      EMPTY_PROMPT_SCREEN,
    );
    const send = nativeTerminalThreads.sendNativeTerminalMessage;
    let failure: (() => Error) | null = null;
    const attempts = vi
      .spyOn(nativeTerminalThreads, "sendNativeTerminalMessage")
      .mockImplementation(async (...args) => {
        if (failure !== null) throw failure();
        return send(...args);
      });
    const warn = vi.spyOn(fixture.harness.deps.logger, "warn");
    return {
      attempts,
      failWith: (next: (() => Error) | null) => {
        failure = next;
      },
      fixture,
      rows: () => listNativeParentNotices(fixture.harness.db, thread.id),
      thread,
      tui,
      warn,
      dropWarnings: () =>
        warn.mock.calls.filter((call) => String(call[1]).startsWith("Dropped")),
    };
  }

  function notify(
    fixture: Fixture,
    parentThreadId: string,
    text: string,
    holdWhileIdle: boolean,
  ) {
    enqueueNativeParentNotice(fixture.harness.deps, {
      holdWhileIdle,
      input: [{ type: "text", text, mentions: [] }],
      message: {
        systemMessageKind: "child-completed",
        systemMessageSubject: null,
      },
      parentThreadId,
    });
  }

  function expireHold(fixture: Fixture, text: string, expiredForMs: number) {
    fixture.harness.db.$client
      .prepare(
        "UPDATE fork_native_parent_notices SET hold_until = ? WHERE text = ?",
      )
      .run(Date.now() - expiredForMs, text);
  }

  it("keeps the held row of a failed batch and delivers it with the next one", async () => {
    const parent = await failingParent();
    const { attempts, failWith, fixture, rows, thread, tui } = parent;
    try {
      failWith(() => new Error("The paste failed"));
      notify(fixture, thread.id, "Held one", true);
      notify(fixture, thread.id, "Urgent two", false);
      await waitFor(() => parent.warn.mock.calls.length > 0, 10_000);
      expect(attempts).toHaveBeenCalledTimes(1);
      expect(rows().map((row) => row.text)).toEqual(["Held one"]);
      expect(parent.dropWarnings()).toEqual([
        [expect.objectContaining({ dropped: 1 }), expect.any(String)],
      ]);
      failWith(null);
      notify(fixture, thread.id, "Later three", false);
      await waitFor(() => rows().length === 0, 10_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain("Held one");
      expect(tui.pastes()[0]).toContain("Later three");
      expect(tui.pastes()[0]).not.toContain("Urgent two");
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("retries an all-held batch of an active parent after 60 seconds, not sooner", async () => {
    const parent = await failingParent();
    const { attempts, failWith, fixture, rows, thread, tui } = parent;
    try {
      setParentTurn(fixture, thread.id, "working");
      failWith(() => new Error("The paste failed"));
      notify(fixture, thread.id, "Held one", true);
      await waitFor(() => parent.warn.mock.calls.length > 0, 10_000);
      expect(rows()).toHaveLength(1);
      expect(parent.dropWarnings()).toEqual([]);
      failWith(null);
      await sleep(3_500);
      passTime(fixture, 30_000);
      await sleep(500);
      passTime(fixture, 20_000);
      await sleep(500);
      expect(attempts).toHaveBeenCalledTimes(1);
      passTime(fixture, 10_000);
      await waitFor(() => rows().length === 0, 10_000);
      expect(attempts).toHaveBeenCalledTimes(2);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain("Held one");
    } finally {
      tui.stop();
    }
  }, 30_000);

  it.each(FAILURES)(
    "keeps an inbox row with an expired hold through $name",
    async ({ create }) => {
      const parent = await failingParent();
      const { attempts, failWith, fixture, rows, thread, tui } = parent;
      try {
        failWith(create);
        notify(fixture, thread.id, "Held one", true);
        expireHold(fixture, "Held one", 1_000);
        await waitFor(() => attempts.mock.calls.length > 0, 10_000);
        passTime(fixture, 11 * 60_000);
        await waitFor(() => attempts.mock.calls.length > 1, 10_000);
        await sleep(500);
        const settled = attempts.mock.calls.length;
        await sleep(3_500);
        passTime(fixture, 30_000);
        await sleep(500);
        passTime(fixture, 20_000);
        await sleep(500);
        expect(attempts).toHaveBeenCalledTimes(settled);
        expect(rows()).toHaveLength(1);
        expect(parent.dropWarnings()).toEqual([]);
        failWith(null);
        passTime(fixture, 10_000);
        await waitFor(() => rows().length === 0, 10_000);
        expect(tui.pastes()).toHaveLength(1);
        expect(tui.pastes()[0]).toContain("Held one");
      } finally {
        tui.stop();
      }
    },
    40_000,
  );

  it.each(FAILURES)(
    "drops inbox rows past the second limit on $name and counts them",
    async ({ create }) => {
      const parent = await failingParent();
      const { failWith, fixture, rows, thread, tui } = parent;
      try {
        failWith(create);
        for (const text of ["Old one", "Old two", "Recent three"]) {
          notify(fixture, thread.id, text, true);
        }
        const past = QUEUED_MESSAGE_INBOX_HOLD_LIMIT_MS + 1_000;
        expireHold(fixture, "Old one", past);
        expireHold(fixture, "Old two", past);
        expireHold(fixture, "Recent three", 1_000);
        await waitFor(() => rows().length < 3, 10_000);
        expect(rows().map((row) => row.text)).toEqual(["Recent three"]);
        expect(parent.dropWarnings()).toEqual([
          [expect.objectContaining({ dropped: 2 }), expect.any(String)],
        ]);
      } finally {
        tui.stop();
      }
    },
    30_000,
  );

  it("slows the retries of a held row when an active parent's input box stays occupied", async () => {
    const parent = await failingParent();
    const { attempts, fixture, rows, thread, tui } = parent;
    try {
      setParentTurn(fixture, thread.id, "working");
      tui.draw("\u001b[3;1H\u001b[2K❯ some text");
      notify(fixture, thread.id, "Held one", true);
      await waitFor(() => attempts.mock.calls.length > 0, 10_000);
      const first = Date.now();
      await waitFor(() => attempts.mock.calls.length > 1, 10_000);
      expect(Date.now() - first).toBeGreaterThan(2_500);
      expect(Date.now() - first).toBeLessThan(10_000);
      const early = attempts.mock.calls.length;
      await Promise.allSettled(
        attempts.mock.results.map((result) => result.value),
      );
      await sleep(100);
      expect(attempts).toHaveBeenCalledTimes(early);
      passTime(fixture, 11 * 60_000);
      await waitFor(() => attempts.mock.calls.length > early, 10_000);
      await sleep(500);
      const settled = attempts.mock.calls.length;
      await sleep(3_500);
      passTime(fixture, 30_000);
      await sleep(500);
      passTime(fixture, 20_000);
      await sleep(500);
      expect(attempts).toHaveBeenCalledTimes(settled);
      expect(rows()).toHaveLength(1);
      expect(parent.dropWarnings()).toEqual([]);
      tui.draw("\u001b[3;1H\u001b[2K\u276f ");
      passTime(fixture, 10_000);
      await waitFor(() => rows().length === 0, 10_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain("Held one");
    } finally {
      tui.stop();
    }
  }, 40_000);

  it("does not make a notice that arrives during a failing delivery wait 60 seconds", async () => {
    const parent = await failingParent();
    const { failWith, fixture, rows, thread, tui } = parent;
    try {
      let arrived = false;
      failWith(() => {
        if (!arrived) {
          arrived = true;
          notify(fixture, thread.id, "Later two", false);
          setParentTurn(fixture, thread.id, "idle");
          failWith(null);
        }
        return new Error("The paste failed");
      });
      setParentTurn(fixture, thread.id, "working");
      notify(fixture, thread.id, "Held one", true);
      await waitFor(() => rows().length === 0, 10_000);
      expect(tui.pastes()).toHaveLength(1);
      expect(tui.pastes()[0]).toContain("Held one");
      expect(tui.pastes()[0]).toContain("Later two");
    } finally {
      tui.stop();
    }
  }, 30_000);

  it("does not let the sweep retry a refusing chat parent before 60 seconds", async () => {
    const fixture = await createFixture();
    const parent = seedThread(fixture.harness.deps, {
      environmentId: fixture.environmentId,
      projectId: fixture.projectId,
      providerId: "claude-code",
      status: "idle",
    });
    const queue = vi
      .spyOn(parentMessages, "queueParentSystemMessage")
      .mockResolvedValue(false);
    notify(fixture, parent.id, "Child 1 finished", false);
    await waitFor(() => queue.mock.calls.length > 0, 10_000);
    await sleep(500);
    passTime(fixture, 30_000);
    await sleep(500);
    expect(queue).toHaveBeenCalledTimes(1);
    passTime(fixture, 31_000);
    await waitFor(() => queue.mock.calls.length > 1, 10_000);
  }, 30_000);
});
