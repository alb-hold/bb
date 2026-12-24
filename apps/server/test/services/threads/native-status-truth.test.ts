import { Buffer } from "node:buffer";
import { captureFirstPartyProviderDeclarations } from "@bb/agent-runtime/test";
import type { PluginProviderDeclaration } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  appendStoredThreadEvent,
  awaitNativeTerminalSessionStart,
  createNativeTerminalThread,
  createTerminalSession,
  getNativeTerminalThread,
  noopNotifier,
  setNativeTerminalThreadTerminal,
  type DbConnection,
} from "@bb/db";
import { turnScope } from "@bb/domain";
import { createMigratedConnection } from "@bb/db/testing";
import { withTestHarness } from "../../helpers/test-app.js";
import { configuredAcpProvider } from "../../helpers/provider-registry.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import {
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../../helpers/commands.js";

async function assignedTranscriptProvider() {
  const [codex] = await captureFirstPartyProviderDeclarations("provider-codex");
  if (codex?.experimental_nativeTerminal === undefined) {
    throw new Error(
      "The Codex fixture must declare native terminal capabilities",
    );
  }
  const nativeTerminal = codex.experimental_nativeTerminal;
  return {
    pluginId: "provider-transcript-fixture",
    declaration: {
      ...codex,
      id: "transcript-fixture",
      displayName: "Transcript Fixture",
      experimental_nativeTerminal: {
        ...nativeTerminal,
        sessionRoot: { env: "FIXTURE_TRANSCRIPT_HOME", home: ".fixture" },
        session: {
          kind: "assigned" as const,
          startArgs: ["--session-id", "{sessionId}"],
          resumeArgs: ["--resume", "{sessionId}"],
          transcript: "projects/*/{sessionId}.jsonl",
        },
        activity: {
          transcript: {
            working: [{ equals: { type: "fixture", state: "working" } }],
            idle: [],
            prompt: [],
          },
        },
      },
    },
  };
}

async function readStatus(args: {
  providerId: string;
  initialStatus: "active" | "idle" | "error";
  expectedStatus: "active" | "idle" | "error";
  priorTurn?: boolean;
  transcript?: string;
  extraProvider?: {
    declaration: PluginProviderDeclaration;
    pluginId: string;
  };
  expectedTranscriptPattern?: string;
  awaitSessionStart?: boolean;
}): Promise<void> {
  const db: DbConnection = createMigratedConnection();
  try {
    await withTestHarness(
      {
        db,
        ...(args.extraProvider === undefined
          ? {}
          : { extraProviders: [args.extraProvider] }),
      },
      async (harness) => {
        const { host, session } = seedHostSession(harness.deps, {
          id: "status-host",
        });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
          path: "/tmp/native-status-worktree",
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId: args.providerId,
          status: args.initialStatus,
        });
        if (args.priorTurn) {
          appendStoredThreadEvent(db, noopNotifier, {
            threadId: thread.id,
            scope: turnScope("completed-old-turn"),
            type: "turn/started",
            data: { providerThreadId: "codex-provider-thread" },
          });
          appendStoredThreadEvent(db, noopNotifier, {
            threadId: thread.id,
            scope: turnScope("completed-old-turn"),
            type: "turn/completed",
            data: {
              providerThreadId: "codex-provider-thread",
              status: "completed",
            },
          });
        }
        createNativeTerminalThread(harness.db, {
          threadId: thread.id,
          providerId: args.providerId,
          nativeSessionId: "legacy-session-123",
          initialPrompt: null,
          initialImages: [],
          model: null,
        });
        if (args.awaitSessionStart || args.initialStatus === "error") {
          const terminal = createTerminalSession(harness.db, {
            cols: 80,
            daemonSessionId: session.id,
            environmentId: environment.id,
            hostId: host.id,
            initialCwd: "/tmp/native-status-worktree",
            rows: 24,
            status: "running",
            threadId: thread.id,
            title: "Native terminal",
          });
          setNativeTerminalThreadTerminal(harness.db, {
            threadId: thread.id,
            terminalSessionId: terminal.id,
          });
          if (args.awaitSessionStart) {
            awaitNativeTerminalSessionStart(harness.db, {
              threadId: thread.id,
              terminalSessionId: terminal.id,
            });
          }
        }
        const responsePromise = harness.app.request(
          `/api/v1/threads/${thread.id}`,
        );
        let capturedCommand = false;
        if (args.transcript !== undefined) {
          const queued = await waitForQueuedCommand(
            harness,
            ({ command }) =>
              command.type === "native_terminal.read_transcript_tail",
            1_000,
          );
          if (queued.command.type === "native_terminal.read_transcript_tail") {
            capturedCommand = true;
            await reportQueuedCommandSuccess(harness, queued, {
              outcome: "available",
              contentBase64: Buffer.from(args.transcript).toString("base64"),
              sizeBytes: Buffer.byteLength(args.transcript),
              truncated: false,
            });
          }
        }
        const response = await responsePromise;
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          status: string;
          runtime?: {
            nativeActivity?: { confirmation: string; evidenceKind: string };
          };
        };
        expect(body.status).toBe(args.expectedStatus);
        if (args.transcript !== undefined) expect(capturedCommand).toBe(true);
        if (args.expectedStatus === "active" && args.transcript !== undefined) {
          expect(body.runtime?.nativeActivity).toMatchObject({
            confirmation: "confirmed",
            evidenceKind: "transcript",
          });
        }
        if (args.awaitSessionStart) {
          expect(
            getNativeTerminalThread(harness.db, thread.id)
              ?.awaitingSessionStart,
          ).toBe(false);
        }
      },
    );
  } finally {
    db.$client.close();
  }
}

describe("native thread status truth", () => {
  it("G3: changes an active native Codex fixture with no first turn to idle", async () => {
    await readStatus({
      providerId: "codex",
      initialStatus: "active",
      expectedStatus: "idle",
    });
  });

  it("preserves a stale active hook-less Codex session after an earlier turn", async () => {
    await readStatus({
      providerId: "codex",
      initialStatus: "active",
      expectedStatus: "active",
      priorTurn: true,
    });
  });

  it("settles a hook-less Claude session whose transcript ends at turn completion", async () => {
    await readStatus({
      providerId: "claude-code",
      initialStatus: "active",
      expectedStatus: "idle",
      priorTurn: true,
      transcript:
        JSON.stringify({
          type: "system",
          subtype: "turn_duration",
          isSidechain: false,
        }) + "\n",
    });
  });

  it("uses assigned transcript capabilities for a non-Claude provider", async () => {
    const provider = await assignedTranscriptProvider();
    await readStatus({
      providerId: "transcript-fixture",
      initialStatus: "idle",
      expectedStatus: "active",
      transcript: JSON.stringify({ type: "fixture", state: "working" }) + "\n",
      extraProvider: provider,
      expectedTranscriptPattern: "projects/*/{sessionId}.jsonl",
    });
  });

  it("caches a missing transcript result for the reconciliation window", async () => {
    const db: DbConnection = createMigratedConnection();
    try {
      await withTestHarness({ db }, async (harness) => {
        const { host } = seedHostSession(harness.deps, { id: "status-host" });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
          path: "/tmp/native-status-worktree",
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId: "claude-code",
          status: "active",
        });
        createNativeTerminalThread(harness.db, {
          threadId: thread.id,
          providerId: "claude-code",
          nativeSessionId: "legacy-session-missing",
          initialPrompt: null,
          initialImages: [],
          model: null,
        });
        const firstResponse = harness.app.request(
          `/api/v1/threads/${thread.id}`,
        );
        const queued = await waitForQueuedCommand(
          harness,
          ({ command }) =>
            command.type === "native_terminal.read_transcript_tail",
        );
        await reportQueuedCommandSuccess(harness, queued, {
          outcome: "missing",
        });
        expect((await firstResponse).status).toBe(200);
        expect(
          (await harness.app.request(`/api/v1/threads/${thread.id}`)).status,
        ).toBe(200);
        const repeatedCommand = await waitForQueuedCommand(
          harness,
          ({ command }) =>
            command.type === "native_terminal.read_transcript_tail",
          100,
        ).catch(() => null);
        expect(repeatedCommand).toBeNull();
      });
    } finally {
      db.$client.close();
    }
  });

  it("returns the thread list while a transcript RPC is still unanswered", async () => {
    const db: DbConnection = createMigratedConnection();
    try {
      await withTestHarness({ db }, async (harness) => {
        const { host } = seedHostSession(harness.deps, { id: "status-host" });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
          path: "/tmp/native-status-worktree",
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId: "claude-code",
          status: "active",
        });
        createNativeTerminalThread(harness.db, {
          threadId: thread.id,
          providerId: "claude-code",
          nativeSessionId: "legacy-session-list",
          initialPrompt: null,
          initialImages: [],
          model: null,
        });
        const responsePromise = harness.app.request("/api/v1/threads");
        const queued = await waitForQueuedCommand(
          harness,
          ({ command }) =>
            command.type === "native_terminal.read_transcript_tail",
        );
        expect((await responsePromise).status).toBe(200);
        if (!queued.rpcRequest || !queued.row.sessionId) {
          throw new Error("Queued transcript read is missing its RPC request");
        }
        expect(
          harness.hub.recordHostOnlineRpcResponse({
            message: {
              type: "host-rpc.response",
              requestId: queued.rpcRequest.requestId,
              commandType: queued.rpcRequest.command.type,
              ok: false,
              errorCode: "answered_after_list",
              errorMessage: "The list returned before this answer",
            },
            sessionId: queued.row.sessionId,
          }),
        ).toEqual({ handled: true });
      });
    } finally {
      db.$client.close();
    }
  });

  it("G4: confirms Working for a hook-less Claude session with an assistant turn in progress", async () => {
    await readStatus({
      providerId: "claude-code",
      initialStatus: "idle",
      expectedStatus: "active",
      transcript:
        JSON.stringify({
          type: "user",
          origin: { kind: "human" },
          message: { content: [{ type: "text", text: "Continue" }] },
        }) +
        "\n" +
        JSON.stringify({
          type: "assistant",
          isSidechain: false,
          message: { content: [{ type: "text", text: "Twisting..." }] },
        }) +
        "\n",
    });
  });

  it("confirms Working and settles session start for an Antigravity session running a command", async () => {
    const agy = await configuredAcpProvider({
      id: "antigravity-acp",
      displayName: "Google Antigravity",
      command: "agy",
      args: ["acp"],
    });
    const postLaunchTimestamp = new Date(Date.now() + 5_000).toISOString();
    await readStatus({
      providerId: "acp-antigravity-acp",
      initialStatus: "idle",
      expectedStatus: "active",
      extraProvider: agy,
      awaitSessionStart: true,
      transcript:
        JSON.stringify({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: postLaunchTimestamp,
          content: "Waiting for background command",
        }) +
        "\n" +
        JSON.stringify({
          step_index: 5,
          source: "MODEL",
          type: "RUN_COMMAND",
          status: "RUNNING",
          created_at: postLaunchTimestamp,
          content: "Running command...",
        }) +
        "\n",
    });
  });

  it("recovers a live-terminal Antigravity session from error when woken by a system message", async () => {
    const agy = await configuredAcpProvider({
      id: "antigravity-acp",
      displayName: "Google Antigravity",
      command: "agy",
      args: ["acp"],
    });
    const postLaunchTimestamp = new Date(Date.now() + 5_000).toISOString();
    await readStatus({
      providerId: "acp-antigravity-acp",
      initialStatus: "error",
      expectedStatus: "active",
      extraProvider: agy,
      transcript:
        JSON.stringify({
          step_index: 6,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: postLaunchTimestamp,
          content: "Done for now",
        }) +
        "\n" +
        JSON.stringify({
          step_index: 7,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: postLaunchTimestamp,
          content: "Background task completed",
        }) +
        "\n",
    });
  });
});
