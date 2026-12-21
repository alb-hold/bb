import { HOST_DAEMON_RESTART_EXIT_CODE } from "@bb/config/machine-service";
import type { WorktreeHolderScan } from "@bb/process-utils";
import { startDesktopBrowserBroker } from "./desktop-browser-broker.js";
import { MachineEnvironment } from "./machine-environment.js";
import { CommandRouter } from "./command-router.js";
import { cancelEnvironmentHooks } from "./command-handlers/environment-hook.js";
import { createDaemon, type HostDaemon } from "./daemon.js";
import {
  createEventSink,
  EventSinkDisposedError,
  type EventSink,
} from "./event-sink.js";
import {
  InteractiveRequestRegistry,
  InteractiveRequestRegistryError,
} from "./interactive-request-registry.js";
import { startEventLoopStallMonitor } from "./event-loop-stall-monitor.js";
import { startHostDaemonHealthMonitor } from "./host-daemon-health-monitor.js";
import { startLocalApiServer, type LocalApiServer } from "./local-api.js";
import type { HostDaemonLocalApiConfig } from "./local-api-config.js";
import type { HostDaemonLogger } from "./logger.js";
import type {
  HostDaemonDaemonWsMessage,
  HostDaemonInteractiveRequestKey,
  HostDaemonOpenThreadWork,
} from "@bb/host-daemon-contract";
import {
  RuntimeManager,
  type RuntimeManagerReapIdleProviderSessionsArgs,
  type RuntimeManagerReapIdleProviderSessionsResult,
  type RuntimeManagerOptions,
} from "./runtime-manager.js";
import { WatchManager } from "./watch-manager.js";
import { ConnectTunnelClient } from "./connect-tunnel/index.js";
import { TerminalDataSocket } from "./terminals/terminal-data-socket.js";
import { TerminalManager } from "./terminals/terminal-manager.js";
import {
  createServerClient,
  ServerResponseError,
  type FetchFn,
} from "./server-client.js";
import {
  cleanupInjectedSkillStagingDirs,
  ensureDataDirSkillsRootPath,
} from "./injected-skills.js";
import {
  ServerConnection,
  type HandleServerSessionInvalidatedArgs,
  type ServerSessionInvalidationSource,
  type CreateReconnectingWebSocket,
} from "./server-connection.js";
import { runtimeErrorLogFields, summarizeError } from "./error-utils.js";
import { ensureThreadStorageRoot } from "./thread-storage-root.js";
import {
  nodeIntervalTimer,
  startWorktreeTrashSweep,
  worktreeTrashSweepDeps,
} from "./worktree-trash-sweep.js";
import {
  createRuntimeShellEnvCache,
  type RuntimeShellEnvRefreshArgs,
} from "./runtime-shell-env-cache.js";
import type {
  AgentRuntime,
  AgentRuntimeOptions,
  RuntimeOpenBackgroundWork,
} from "@bb/agent-runtime";
import { createProtocolSelfUpdater } from "./protocol-self-update.js";
import type { ServerRouteResolver } from "./server-routes.js";
import {
  disposeParcelWatcherBackend,
  type HostWatcher,
} from "@bb/host-watcher";
import { PluginHostManager } from "./plugin-host-manager.js";
import {
  createMachineFactsReader,
  type MachineFactsReader,
} from "./machine-facts.js";
import { resolveHostPlatform } from "./host-platform.js";
import type { SkillTreeTransport } from "./skill-trees.js";
import { writeMachineSuspensionMarker } from "./suspension-marker.js";
import {
  defaultServerMoveServiceOptions,
  ServerMoveService,
} from "./server-move/service.js";
import {
  defaultCommandOutputReader,
  ensureUnitOomPolicy,
} from "./server-move/unit-oom-policy.js";

interface SessionState {
  value: string | null;
}

const INTERACTIVE_INTERRUPT_RETRY_DELAY_MS = 1_000;
const INTERACTIVE_INTERRUPT_MAX_RETRY_DELAY_MS = 60_000;
const IDLE_PROVIDER_SESSION_REAP_INTERVAL_MS = 5 * 60 * 1000;
const RUNTIME_SHELL_ENV_REFRESH_TTL_MS = 10_000;
const ENDED_INTERACTIVE_REQUEST_REASON =
  "The question was closed while the host was disconnected";

function collectOpenThreadWork(args: {
  backgroundWork: readonly RuntimeOpenBackgroundWork[];
  interactiveRequests: readonly HostDaemonInteractiveRequestKey[];
}): HostDaemonOpenThreadWork[] {
  const byThreadId = new Map<string, HostDaemonOpenThreadWork>();
  const threadWork = (threadId: string): HostDaemonOpenThreadWork => {
    const existing = byThreadId.get(threadId);
    if (existing) return existing;
    const created: HostDaemonOpenThreadWork = {
      threadId,
      backgroundItemIds: [],
      interactiveRequests: [],
    };
    byThreadId.set(threadId, created);
    return created;
  };
  for (const work of args.backgroundWork) {
    threadWork(work.threadId).backgroundItemIds.push(...work.itemIds);
  }
  for (const request of args.interactiveRequests) {
    threadWork(request.threadId).interactiveRequests.push(request);
  }
  return [...byThreadId.values()];
}

interface IdleProviderSessionReaperTimer {
  clear(): void;
  unref(): void;
}

type IdleProviderSessionReaperIntervalFn = (
  callback: () => void,
  intervalMs: number,
) => IdleProviderSessionReaperTimer;

interface IdleProviderSessionReaper {
  setTimeoutMinutes(value: number): void;
  stop(): void;
}

interface IdleProviderSessionReaperRuntimeManager {
  reapIdleProviderSessions(
    args: RuntimeManagerReapIdleProviderSessionsArgs,
  ): Promise<RuntimeManagerReapIdleProviderSessionsResult>;
}

interface StartIdleProviderSessionReaperArgs {
  logger: HostDaemonLogger;
  nowMs: () => number;
  runtimeManager: IdleProviderSessionReaperRuntimeManager;
  setIntervalFn: IdleProviderSessionReaperIntervalFn;
}

interface CreateHostDaemonAppOptions {
  testWorktreeHolderScan?: WorktreeHolderScan;
  dataDir: string;
  routes: ServerRouteResolver;
  hostKey: string;
  bridgeBundleDir?: string;
  hostId: string;
  hostName: string;
  instanceId: string;
  appUrl?: string;
  devAppPort?: number;
  logger: HostDaemonLogger;
  autoUpdate?: boolean;
  supervised?: boolean;
  releaseLock: () => Promise<void>;
  localApiConfig: HostDaemonLocalApiConfig | null;
  createRuntime?: RuntimeManagerOptions["createRuntime"];
  runtimeShellEnv?: AgentRuntimeOptions["shellEnv"];
  runtimeShellEnvResolvedAtMs?: number;
  resolveRuntimeShellEnv?: () => Promise<
    NonNullable<AgentRuntimeOptions["shellEnv"]>
  >;
  nowMs?: () => number;
  hostWatcher?: HostWatcher;
  machineFacts?: MachineFactsReader;
  fetchFn?: FetchFn;
  createWebSocket?: CreateReconnectingWebSocket;
  closeMachineAuthProxy?: () => Promise<void>;
  exitProcess?: (code: number) => void;
}

export interface HostDaemonApp {
  daemon: HostDaemon;
  eventSink: EventSink;
  localApi: LocalApiServer | null;
  runtimeManager: RuntimeManager;
  watchManager: WatchManager;
  connectTunnel: ConnectTunnelClient;
  terminalManager: TerminalManager;
  router: CommandRouter;
  connection: ServerConnection;
}

type PendingInteractiveInterruptRequest =
  | {
      kind: "threads";
      providerId: string;
      reason: string;
      threadIds: readonly string[];
    }
  | {
      kind: "withdrawn";
      reason: string;
      request: HostDaemonInteractiveRequestKey;
    };

const WITHDRAWN_INTERACTIVE_REQUEST_REASON =
  "The agent stopped waiting for this answer";

export function startIdleProviderSessionReaper(
  args: StartIdleProviderSessionReaperArgs,
): IdleProviderSessionReaper {
  let timeoutMinutes: number | null = null;
  let running = false;
  const timer = args.setIntervalFn(() => {
    if (running || timeoutMinutes === null) {
      return;
    }
    running = true;
    void args.runtimeManager
      .reapIdleProviderSessions({
        idleForMs: timeoutMinutes * 60_000,
        nowMs: args.nowMs(),
      })
      .then((result) => {
        if (result.reapedSessions.length === 0) {
          return;
        }
        args.logger.info(
          {
            count: result.reapedSessions.length,
            sessions: result.reapedSessions.map((session) => ({
              environmentId: session.environmentId,
              idleForMs: session.idleForMs,
              providerId: session.providerId,
              threadId: session.threadId,
            })),
          },
          "Reaped idle provider sessions",
        );
      })
      .catch((error) => {
        args.logger.warn(
          {
            ...runtimeErrorLogFields(error),
          },
          "Idle provider session reaper failed",
        );
      })
      .finally(() => {
        running = false;
      });
  }, IDLE_PROVIDER_SESSION_REAP_INTERVAL_MS);
  timer.unref();
  return {
    setTimeoutMinutes(value) {
      timeoutMinutes = value;
    },
    stop() {
      timer.clear();
    },
  };
}

interface SessionRequestArgs<TResult> {
  request: () => Promise<TResult>;
  source: ServerSessionInvalidationSource;
}

interface MaybeInvalidateSessionArgs {
  error: unknown;
  observedSessionId: string | null;
  source: ServerSessionInvalidationSource;
}

export async function createHostDaemonApp(
  options: CreateHostDaemonAppOptions,
): Promise<HostDaemonApp> {
  const machineEnvironment = new MachineEnvironment(
    process.env,
    options.runtimeShellEnv ?? {},
  );
  const threadStorageRootPath = await ensureThreadStorageRoot(options.dataDir);
  const dataDirSkillsRootPath = await ensureDataDirSkillsRootPath(
    options.dataDir,
  );
  await cleanupInjectedSkillStagingDirs({
    dataDir: options.dataDir,
    keepCatalogHashes: [],
    logger: options.logger,
  });
  const sessionState: SessionState = {
    value: null,
  };
  const pendingInteractiveInterrupts = new Map<
    string,
    PendingInteractiveInterruptRequest
  >();
  let runtimeManager: RuntimeManager;
  let watchManager: WatchManager;
  let flushPendingInteractiveInterruptsPromise: Promise<void> | null = null;
  let interactiveInterruptRetryTimeout: ReturnType<typeof setTimeout> | null =
    null;
  let interactiveInterruptRetryDelayMs = INTERACTIVE_INTERRUPT_RETRY_DELAY_MS;
  let eventSink: EventSink;
  let handleServerSessionInvalidated = (
    _args: HandleServerSessionInvalidatedArgs,
  ): void => undefined;

  function maybeInvalidateServerSession(
    args: MaybeInvalidateSessionArgs,
  ): void {
    if (
      args.observedSessionId === null ||
      !(args.error instanceof ServerResponseError) ||
      args.error.code !== "inactive_session"
    ) {
      return;
    }

    handleServerSessionInvalidated({
      code: "inactive_session",
      observedSessionId: args.observedSessionId,
      source: args.source,
    });
  }

  async function runSessionRequest<TResult>(
    args: SessionRequestArgs<TResult>,
  ): Promise<TResult> {
    const observedSessionId = sessionState.value;
    try {
      return await args.request();
    } catch (error) {
      maybeInvalidateServerSession({
        error,
        observedSessionId,
        source: args.source,
      });
      throw error;
    }
  }

  async function flushThreadEvents(): Promise<void> {
    await eventSink.flush();
  }

  const routes = options.routes;
  const serverUrl = routes.anchorUrl;
  const machineFacts =
    options.machineFacts ??
    createMachineFactsReader({
      platform: resolveHostPlatform(),
      logger: options.logger,
    });
  const serverClient = createServerClient({
    target: () => routes.active(),
    guardedDownloadTarget: () => routes.guardedDownloadTarget(),
    hasMachineCredential: () => routes.connectGate() !== null,
    machineFacts: () => machineFacts.read(),
    hostKey: options.hostKey,
    logger: options.logger,
    getSessionId: () => {
      if (!sessionState.value) {
        throw new Error("Server session is not open");
      }
      return sessionState.value;
    },
    beforeInteractiveRequestRegistrationAttempt: flushThreadEvents,
    fetchFn: options.fetchFn,
  });

  function buildInteractiveInterruptKey(
    request: PendingInteractiveInterruptRequest,
  ): string {
    switch (request.kind) {
      case "threads":
        return [
          request.kind,
          request.providerId,
          request.reason,
          [...request.threadIds].sort().join(","),
        ].join("|");
      case "withdrawn":
        return [
          request.kind,
          request.request.threadId,
          request.request.providerId,
          request.request.providerThreadId,
          request.request.providerRequestId,
        ].join("|");
    }
  }

  function sendInteractiveInterrupt(
    request: PendingInteractiveInterruptRequest,
  ): Promise<unknown> {
    switch (request.kind) {
      case "threads":
        return runSessionRequest({
          source: "interruptInteractiveRequests",
          request: () => serverClient.interruptInteractiveRequests(request),
        });
      case "withdrawn":
        return runSessionRequest({
          source: "withdrawInteractiveRequest",
          request: () => serverClient.withdrawInteractiveRequest(request),
        });
    }
  }

  function clearInteractiveInterruptRetry(): void {
    if (interactiveInterruptRetryTimeout !== null) {
      clearTimeout(interactiveInterruptRetryTimeout);
      interactiveInterruptRetryTimeout = null;
    }
  }

  function scheduleInteractiveInterruptRetry(): void {
    if (
      interactiveInterruptRetryTimeout !== null ||
      sessionState.value === null ||
      pendingInteractiveInterrupts.size === 0
    ) {
      return;
    }

    const delayMs = interactiveInterruptRetryDelayMs;
    interactiveInterruptRetryDelayMs = Math.min(
      delayMs * 2,
      INTERACTIVE_INTERRUPT_MAX_RETRY_DELAY_MS,
    );
    interactiveInterruptRetryTimeout = setTimeout(() => {
      interactiveInterruptRetryTimeout = null;
      flushPendingInteractiveInterruptsSafely();
    }, delayMs);
  }

  function isRejectedInteractiveInterrupt(error: unknown): boolean {
    return (
      error instanceof ServerResponseError &&
      !error.retryable &&
      error.code !== "inactive_session"
    );
  }

  async function flushPendingInteractiveInterrupts(): Promise<void> {
    if (flushPendingInteractiveInterruptsPromise) {
      await flushPendingInteractiveInterruptsPromise;
      return;
    }

    clearInteractiveInterruptRetry();

    flushPendingInteractiveInterruptsPromise = (async () => {
      while (sessionState.value !== null) {
        const nextEntry = pendingInteractiveInterrupts.entries().next().value;
        if (!nextEntry) {
          return;
        }

        const [key, request] = nextEntry;
        try {
          await sendInteractiveInterrupt(request);
          pendingInteractiveInterrupts.delete(key);
          interactiveInterruptRetryDelayMs =
            INTERACTIVE_INTERRUPT_RETRY_DELAY_MS;
        } catch (error) {
          const logFields = {
            ...(request.kind === "threads"
              ? { providerId: request.providerId, threadIds: request.threadIds }
              : request.request),
            ...runtimeErrorLogFields(error),
          };
          if (isRejectedInteractiveInterrupt(error)) {
            pendingInteractiveInterrupts.delete(key);
            options.logger.warn(
              logFields,
              "Dropped pending interactive interrupt request the server rejected",
            );
            continue;
          }
          options.logger.warn(
            logFields,
            "Failed to flush pending interactive interrupt request",
          );
          scheduleInteractiveInterruptRetry();
          return;
        }
      }
    })();

    try {
      await flushPendingInteractiveInterruptsPromise;
    } finally {
      flushPendingInteractiveInterruptsPromise = null;
    }
  }

  function flushPendingInteractiveInterruptsSafely(): void {
    void flushPendingInteractiveInterrupts().catch((error) => {
      options.logger.warn(
        runtimeErrorLogFields(error),
        "Failed to flush pending interactive interrupt requests",
      );
    });
  }

  function enqueueInteractiveInterrupt(
    request: PendingInteractiveInterruptRequest,
  ): void {
    pendingInteractiveInterrupts.set(
      buildInteractiveInterruptKey(request),
      request,
    );
    if (interactiveInterruptRetryTimeout === null) {
      flushPendingInteractiveInterruptsSafely();
    }
  }

  eventSink = createEventSink({
    isSessionOpen: () => sessionState.value !== null,
    logger: options.logger,
    postEvents: (events) =>
      runSessionRequest({
        source: "postEvents",
        request: () => serverClient.postEvents(events),
      }),
  });

  const interactiveRequestRegistry = new InteractiveRequestRegistry({
    registerRequest: (request) =>
      runSessionRequest({
        source: "registerInteractiveRequest",
        request: () => serverClient.registerInteractiveRequest(request),
      }),
    onRegistrationFailure: ({ error, request }) => {
      enqueueInteractiveInterrupt({
        kind: "threads",
        providerId: request.providerId,
        reason: `Failed to register interactive request while provider was waiting: ${error.message}`,
        threadIds: [request.threadId],
      });
    },
    onRequestWithdrawn: (request) => {
      enqueueInteractiveInterrupt({
        kind: "withdrawn",
        reason: WITHDRAWN_INTERACTIVE_REQUEST_REASON,
        request: {
          threadId: request.threadId,
          providerId: request.providerId,
          providerThreadId: request.providerThreadId,
          providerRequestId: request.providerRequestId,
        },
      });
    },
  });

  let sendServerMessage = (_message: HostDaemonDaemonWsMessage) => false;
  function logHostWatchError(fields: Record<string, string>): void {
    options.logger.warn(
      fields,
      "Host filesystem watch error (live updates for this path may be stale until it recovers)",
    );
  }
  watchManager = new WatchManager({
    hostWatcher: options.hostWatcher,
    refreshWorkspace: (args) =>
      runtimeManager.refreshEnvironmentWorkspace(args),
    shellEnv: () => runtimeManager.getShellEnv(),
    threadStorageRootPath,
    onThreadStorageChanged: ({ threadId }) => {
      sendServerMessage({
        type: "thread-storage-change",
        threadId,
      });
    },
    onThreadStorageWatchError: ({ error }) => {
      logHostWatchError({
        watchSource: "thread-storage",
        rootPath: error.rootPath,
        watchError: error.message,
      });
    },
    onWorkspaceStatusChanged: ({ environmentId, changeKinds }) => {
      for (const change of changeKinds) {
        sendServerMessage({
          type: "environment-change",
          environmentId,
          change,
        });
      }
    },
    onWorkspaceMetadataChanged: ({ environmentId, workspace }) => {
      sendServerMessage({
        type: "environment-metadata-change",
        environmentId,
        workspace,
      });
    },
    onWorkspaceStatusWatchError: ({ error }) => {
      logHostWatchError({
        watchSource: "workspace-status",
        environmentId: error.environmentId,
        rootPath: error.rootPath,
        watchError: error.message,
      });
    },
  });
  const connectTunnel = new ConnectTunnelClient({
    gate: () => routes.connectGate(),
    hostName: options.hostName,
    fetchFn: options.fetchFn,
    logger: options.logger,
    onIdentity: (identity) => {
      sendServerMessage({
        type: "connect-tunnel.identity",
        identity,
      });
    },
    onStatusChange: (status) => {
      options.logger.debug(
        { connectTunnelStatus: status },
        "Machine tunnel status",
      );
    },
  });
  const skillTreeTransport: SkillTreeTransport = {
    fetchManifest: (treeHash) =>
      runSessionRequest({
        source: "fetchSkillTree",
        request: () => serverClient.fetchSkillTreeManifest(treeHash),
      }),
    fetchContent: (treeHash, paths) =>
      runSessionRequest({
        source: "fetchSkillTree",
        request: () => serverClient.fetchSkillTreeContent(treeHash, paths),
      }),
  };
  runtimeManager = new RuntimeManager({
    bridgeBundleDir: options.bridgeBundleDir,
    createRuntime: options.createRuntime,
    dataDir: options.dataDir,
    dataDirSkillsRootPath,
    skillTreeTransport,
    hostWatcher: options.hostWatcher,
    logger: options.logger,
    shellEnv: options.runtimeShellEnv,
    applyMachineEnvironment: (shell) =>
      machineEnvironment.shellEnvironment(shell),
    onEvent: ({ environmentId, event, delivery }) => {
      if (event.type === "turn/completed" && event.scope.kind === "turn") {
        const reason =
          "The provider completed the turn without waiting for this interaction";
        for (const providerId of interactiveRequestRegistry.settleCompletedTurn(
          {
            reason,
            threadId: event.threadId,
            turnId: event.scope.turnId,
          },
        )) {
          enqueueInteractiveInterrupt({
            kind: "threads",
            providerId,
            threadIds: [event.threadId],
            reason,
          });
        }
      }
      try {
        eventSink.emit({
          threadId: event.threadId,
          event,
          ...(delivery === undefined ? {} : { delivery }),
        });
      } catch (error) {
        if (error instanceof EventSinkDisposedError) {
          options.logger.warn(
            {
              environmentId,
              eventType: event.type,
              threadId: event.threadId,
            },
            "Ignoring runtime event received after event sink disposal",
          );
          return;
        }
        throw error;
      }
    },
    onInjectedSkillsChanged: (change) => {
      options.logger.debug(
        {
          changedPaths: change.changedPaths,
          sourceType: change.sourceType,
        },
        "Injected skills changed; future runtime launches will rescan",
      );
    },
    onDataDirSkillsWatchError: ({ error }) => {
      logHostWatchError({
        watchSource: "data-dir-skills",
        rootPath: error.rootPath,
        watchError: error.message,
      });
    },
    onToolCall: async (request, signal) => {
      try {
        await flushThreadEvents();
        signal?.throwIfAborted();
        return await runSessionRequest({
          source: "callTool",
          request: () => serverClient.callTool(request, signal),
        });
      } catch (error) {
        options.logger.error(
          {
            tool: request.tool,
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
            turnId: request.turnId,
            callId: request.callId,
            err: error,
          },
          "Failed to forward dynamic tool call to server",
        );
        throw error;
      }
    },
    onInteractiveRequest: async (request, signal) => {
      try {
        return await interactiveRequestRegistry.registerAndWait(
          request,
          signal,
        );
      } catch (error) {
        if (
          error instanceof InteractiveRequestRegistryError &&
          error.code === "interactive_request_withdrawn"
        ) {
          options.logger.info(
            {
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              turnId: request.turnId,
              providerRequestId: request.providerRequestId,
              kind: request.payload.kind,
            },
            "Interactive provider request withdrawn by the provider",
          );
          throw error;
        }
        if (
          error instanceof InteractiveRequestRegistryError &&
          (error.code === "interactive_request_rejected" ||
            error.code === "interactive_request_ended")
        ) {
          options.logger.warn(
            {
              interactiveRequestErrorCode: error.code,
              ...summarizeError(error),
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              turnId: request.turnId,
              providerRequestId: request.providerRequestId,
              kind: request.payload.kind,
            },
            "Interactive provider request rejected by server",
          );
          throw error;
        }
        options.logger.error(
          {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
            turnId: request.turnId,
            providerRequestId: request.providerRequestId,
            kind: request.payload.kind,
            err: error,
          },
          "Failed to forward interactive provider request to server",
        );
        throw error;
      }
    },
    onProcessExit: (info) => {
      const threadIds = info.threads.map((thread) => thread.threadId);
      if (info.bridgeWorker !== null) {
        options.logger.info(
          {
            bridgeWorkerId: info.bridgeWorker.id,
            pid: info.bridgeWorker.pid,
            providerId: info.providerId,
            threadIds,
            reason: info.expected ? "stopped-by-daemon" : "exited-on-its-own",
            code: info.code,
            signal: info.signal,
          },
          "Provider bridge worker exited; its registry entry is removed",
        );
      }
      if (!info.expected && info.stderr) {
        options.logger.warn(
          {
            providerId: info.providerId,
            threadIds,
            code: info.code,
            signal: info.signal,
            stderr: info.stderr,
          },
          "Unexpected provider process exited with stderr",
        );
      }
      if (threadIds.length === 0) {
        return;
      }
      const reason = `Provider "${info.providerId}" exited while awaiting user interaction`;
      interactiveRequestRegistry.interruptThreads({
        providerId: info.providerId,
        threadIds,
        reason,
      });

      enqueueInteractiveInterrupt({
        kind: "threads",
        providerId: info.providerId,
        threadIds,
        reason,
      });
    },
    threadStorageRootPath,
  });
  const nowMs = options.nowMs ?? Date.now;
  const runtimeShellEnvCache = createRuntimeShellEnvCache({
    applyShellEnv: (shellEnv) => runtimeManager.replaceBaseShellEnv(shellEnv),
    now: nowMs,
    onRefreshError: (error) => {
      options.logger.warn(
        { err: error },
        "Background login-shell environment refresh failed",
      );
    },
    readShellEnv: () => runtimeManager.getShellEnv(),
    ttlMs: RUNTIME_SHELL_ENV_REFRESH_TTL_MS,
    ...(options.resolveRuntimeShellEnv
      ? { resolveShellEnv: options.resolveRuntimeShellEnv }
      : {}),
    ...(options.runtimeShellEnvResolvedAtMs === undefined
      ? {}
      : { resolvedAtMs: options.runtimeShellEnvResolvedAtMs }),
  });
  const withMaintenanceRuntime = async <TResult>(
    shellEnv: RuntimeShellEnvRefreshArgs & { providerId?: string },
    request: (runtime: AgentRuntime) => Promise<TResult>,
  ): Promise<TResult> => {
    await runtimeShellEnvCache.refresh(shellEnv);
    return runtimeManager.withProviderMaintenanceRuntime(
      {
        dataDir: options.dataDir,
        ...(shellEnv.providerId === undefined
          ? {}
          : { providerId: shellEnv.providerId }),
      },
      request,
    );
  };
  const idleProviderSessionReaper = startIdleProviderSessionReaper({
    logger: options.logger,
    nowMs: Date.now,
    runtimeManager,
    setIntervalFn: (callback, intervalMs) => {
      const timer = setInterval(callback, intervalMs);
      return {
        clear() {
          clearInterval(timer);
        },
        unref() {
          timer.unref();
        },
      };
    },
  });
  const worktreeTrashSweep =
    process.platform === "darwin"
      ? startWorktreeTrashSweep({
          deps: worktreeTrashSweepDeps({
            daemonDataDir: options.dataDir,
            logger: options.logger,
            testWorktreeHolderScan: options.testWorktreeHolderScan,
          }),
          setIntervalFn: nodeIntervalTimer,
        })
      : null;
  const terminalManager: TerminalManager = new TerminalManager({
    logger: options.logger,
    runtimeManager,
    sendMessage: (message) =>
      (message.type === "terminal.output" &&
        terminalDataSocket.sendOutput(message)) ||
      sendServerMessage(message),
  });
  const terminalDataSocket = new TerminalDataSocket({
    hostKey: options.hostKey,
    logger: options.logger,
    onAttached: () => terminalManager.releaseOutputStreams(),
    onDetached: () => terminalManager.releaseOutputStreams(),
    onMessage: (message) => {
      void terminalManager.handleMessage(message).catch((error: unknown) => {
        options.logger.warn(
          { terminalId: message.terminalId, ...runtimeErrorLogFields(error) },
          "Failed to handle a terminal data socket message",
        );
      });
    },
    serverHeaders: routes.anchorHeaders,
    serverUrl,
  });
  const pluginHostManager = new PluginHostManager({
    dataDir: options.dataDir,
    testWorktreeHolderScan: options.testWorktreeHolderScan,
    hostWatcher: options.hostWatcher,
    logger: options.logger,
    shellEnv: () => runtimeManager.getShellEnv(),
    fetchArtifact: (args) =>
      runSessionRequest({
        source: "fetchPluginHostArtifact",
        request: () => serverClient.fetchPluginHostArtifact(args),
      }),
    onWorkerExit: (event) => {
      sendServerMessage({
        type: "plugin-host.worker-exited",
        ...event,
      });
    },
    onWorkerOutput: (event) => {
      sendServerMessage({
        type: "plugin-host.worker-output",
        ...event,
      });
    },
    onSignal: (event) => {
      sendServerMessage({
        type: "plugin-host.signal",
        ...event,
      });
    },
  });

  const desktopBrowserBroker = await startDesktopBrowserBroker({
    dataDir: options.dataDir,
    hostId: options.hostId,
    logger: options.logger,
    serverUrl,
    onChanged: (event) => sendServerMessage(event),
  });

  let requestServerMoveShutdown = async (
    _reason: string,
    _exitCode: 0 | 1,
  ): Promise<void> => undefined;
  const serverMove = new ServerMoveService({
    ...defaultServerMoveServiceOptions(),
    dataDir: options.dataDir,
    hostId: options.hostId,
    serverUrl,
    hostKey: options.hostKey,
    serverHeaders: routes.anchorHeaders,
    hostDaemonPort: options.localApiConfig?.port ?? null,
    autoUpdate: options.autoUpdate ?? false,
    supervised: options.supervised ?? false,
    logger: options.logger,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    isServerSessionOpen: () => sessionState.value !== null,
    getShellEnv: () => runtimeManager.getShellEnv(),
    emitProgress: (message) => {
      sendServerMessage(message);
    },
    requestShutdown: (reason, exitCode) =>
      requestServerMoveShutdown(reason, exitCode),
  });

  const router = new CommandRouter({
    testWorktreeHolderScan: options.testWorktreeHolderScan,
    emitEnvironmentHookProgress: (message) => sendServerMessage(message),
    desktopBrowserBroker,
    terminalDataSocket,
    dataDir: options.dataDir,
    fetchProjectAttachment: (args) =>
      runSessionRequest({
        source: "fetchProjectAttachment",
        request: () => serverClient.fetchProjectAttachment(args),
      }),
    skillTreeTransport,
    fetchPluginHostArtifact: (args) =>
      runSessionRequest({
        source: "fetchPluginHostArtifact",
        request: () => serverClient.fetchPluginHostArtifact(args),
      }),
    runtimeManager,
    listModels: (args) =>
      withMaintenanceRuntime(
        { allowStale: false, providerId: args.providerId },
        (runtime) => runtime.listModels(args),
      ),
    listCommands: (args) =>
      withMaintenanceRuntime(
        { allowStale: true, providerId: args.providerId },
        (runtime) => runtime.listCommands(args),
      ),
    providerHealth: (args) =>
      withMaintenanceRuntime(
        { allowStale: false, providerId: args.providerId },
        (runtime) => runtime.providerHealth(args),
      ),
    providerUsage: (args) =>
      withMaintenanceRuntime(
        { allowStale: true, providerId: args.providerId },
        (runtime) => runtime.providerUsage(args),
      ),
    providerInstallationStatus: (args) =>
      withMaintenanceRuntime(
        { allowStale: false, providerId: args.providerId },
        (runtime) => runtime.providerInstallationStatus(args),
      ),
    providerInstallationRun: (args) =>
      withMaintenanceRuntime(
        { allowStale: false, providerId: args.providerId },
        (runtime) => runtime.providerInstallationRun(args),
      ),
    refreshShellEnv: async (args) => {
      await runtimeShellEnvCache.refresh(args);
    },
    resolveInteractiveRequest: async (request) => {
      interactiveRequestRegistry.resolve(request);
    },
    ensureConnectTunnelIdentity: () => connectTunnel.ensureTunnelIdentity(),
    serverMove,
    pluginHostManager,
    threadStorageRootPath,
    logger: options.logger,
    eventSink,
  });

  let requestDaemonRestart = (): void => undefined;
  let requestMachineShutdown = async (): Promise<void> => undefined;
  const connection = new ServerConnection({
    routes,
    hostKey: options.hostKey,
    hostId: options.hostId,
    hostName: options.hostName,
    dataDir: options.dataDir,
    instanceId: options.instanceId,
    localApiPort: options.localApiConfig?.port ?? null,
    logger: options.logger,
    serverClient,
    protocolSelfUpdater: createProtocolSelfUpdater({
      dataDir: options.dataDir,
      enabled: options.autoUpdate ?? false,
      fetchFn: options.fetchFn,
      logger: options.logger,
      downloadTarget: () => routes.guardedDownloadTarget(),
    }),
    onSelfUpdateInstalled: () => requestDaemonRestart(),
    onMachineShutdown: () => requestMachineShutdown(),
    onInteractiveRequestsEnded: ({ reason, requests }) =>
      interactiveRequestRegistry.endRequests(requests, reason),
    onServerMoved: (notice) => serverMove.handleServerMoved(notice),
    onMachineEnvironment: (environment) => {
      if (machineEnvironment.replace(environment.entries)) {
        void runtimeManager.invalidateProviderMaintenanceRuntime();
      }
    },
    onIdleProviderSessionTimeout: (value) =>
      idleProviderSessionReaper.setTimeoutMinutes(value),
    createWebSocket: options.createWebSocket,
    getTurnCommandThreadIds: () => router.listThreadIdsHandlingTurnCommands(),
    getActiveThreads: () => runtimeManager.listActiveThreads(),
    hasOpenBackgroundWork: () => runtimeManager.hasOpenBackgroundWork(),
    getUndeliveredEventThreadIds: () => eventSink.listUndeliveredThreadIds(),
    getOpenThreadWork: () =>
      collectOpenThreadWork({
        backgroundWork: runtimeManager.listOpenBackgroundWork(),
        interactiveRequests: interactiveRequestRegistry.listOpenRequests(),
      }),
    getLoadedEnvironments: () => runtimeManager.listLoadedEnvironments(),
    getAdoptedThreads: () => runtimeManager.listAdoptedBridgeThreads(),
    onHostRpcRequest: async (message) => {
      const response = await router.handleOnlineRpcRequest(message);
      sendServerMessage(response);
    },
    onHostRpcCancel: (message) => router.cancelOnlineRpcRequest(message),
    onWatchSetReplace: async (message) => {
      await watchManager.replaceWatchSet({
        generation: message.generation,
        workspaceTargets: message.workspaceTargets,
        threadStorageTargets: message.threadStorageTargets,
      });
    },
    onConnectSharesReplace: (message) => {
      connectTunnel.replaceShareSet({
        generation: message.generation,
        ports: message.ports,
      });
    },
    onTerminalMessage: (message) => terminalManager.handleMessage(message),
    onSessionOpened: async (session) => {
      if (sessionState.value !== session.sessionId) {
        terminalDataSocket.close();
      }
      sessionState.value = session.sessionId;
      if (session.endedInteractiveRequests.length > 0) {
        interactiveRequestRegistry.endRequests(
          session.endedInteractiveRequests,
          ENDED_INTERACTIVE_REQUEST_REASON,
        );
        options.logger.info(
          {
            requests: session.endedInteractiveRequests,
            sessionId: session.sessionId,
          },
          "Ended provider questions the server no longer waits on",
        );
      }
      connectTunnel.replaceAuthoritativeShareSet(session.connectShares);
      await pluginHostManager.reconcileGenerations(
        session.pluginHostGenerations,
      );
      if (session.retiredEnvironmentIds.length > 0) {
        await Promise.all(
          session.retiredEnvironmentIds.map((environmentId) =>
            runtimeManager.forgetEnvironment(environmentId),
          ),
        );
        options.logger.info(
          {
            environmentIds: session.retiredEnvironmentIds,
            sessionId: session.sessionId,
          },
          "Retired locally loaded environments after session reconciliation",
        );
      }
      await watchManager.replaceAuthoritativeWatchSet(session.watchSet);
      void eventSink.flush().catch((error) => {
        options.logger.warn(
          {
            sessionId: session.sessionId,
            ...runtimeErrorLogFields(error),
          },
          "Failed to flush pending daemon events after session opened",
        );
      });
      flushPendingInteractiveInterruptsSafely();
    },
    setSession: (session) => {
      sessionState.value = session?.sessionId ?? null;
      desktopBrowserBroker.setConnected(session !== null);
      if (session === null) {
        terminalDataSocket.close();
        terminalManager.releaseOutputStreams();
        clearInteractiveInterruptRetry();
        interactiveInterruptRetryDelayMs = INTERACTIVE_INTERRUPT_RETRY_DELAY_MS;
        return;
      }
      void runtimeManager
        .completeBridgeWorkerAdoption((threadIds) =>
          serverClient.fetchActiveTurnIds(threadIds),
        )
        .catch((error) => {
          options.logger.error(
            { err: error },
            "Completing provider bridge worker adoption failed",
          );
        });
    },
  });
  sendServerMessage = (message) => connection.sendMessage(message);
  handleServerSessionInvalidated = (args) =>
    connection.handleSessionInvalidated(args);

  const localApi = options.localApiConfig
    ? await startLocalApiServer({
        dataDir: options.dataDir,
        hostId: options.hostId,
        logger: options.logger,
        localApiConfig: options.localApiConfig,
        serverUrl,
        serverPort: Number(new URL(serverUrl).port) || 0,
        devAppPort: options.devAppPort,
        appUrl: options.appUrl,
        getConnected: () => connection.sessionId != null,
        shellEnv: () => runtimeManager.getShellEnv(),
      })
    : null;
  const eventLoopStallMonitor = startEventLoopStallMonitor({
    logger: options.logger,
  });
  const hostDaemonHealthMonitor = startHostDaemonHealthMonitor({
    logger: options.logger,
    getWatchCounts: () => ({
      workspaceWatches: watchManager.workspaceWatchCount(),
      threadStorageTargets: watchManager.threadStorageWatchTargetCount(),
    }),
  });

  const daemon = createDaemon({
    identity: {
      hostId: options.hostId,
      hostName: options.hostName,
      instanceId: options.instanceId,
    },
    logger: options.logger,
    releaseLock: options.releaseLock,
    ...(options.exitProcess ? { exitProcess: options.exitProcess } : {}),
    flushEvents: async () => {
      await eventSink.flush();
    },
    shutdownRuntimes: async () => {
      idleProviderSessionReaper.stop();
      worktreeTrashSweep?.stop();
      eventLoopStallMonitor.stop();
      hostDaemonHealthMonitor.stop();
      await announceDetachedThreads({
        connectionOpen: () => sessionState.value !== null,
        postDetachNotice: (threadIds) =>
          serverClient.postDetachNotice(threadIds),
        threadIds: runtimeManager
          .listActiveThreads()
          .map((thread) => thread.threadId),
        timeoutMs: DETACH_NOTICE_TIMEOUT_MS,
      }).catch((error) => {
        options.logger.warn(
          { err: error },
          "Could not tell the server which threads to expect back",
        );
      });
      await cancelEnvironmentHooks(runtimeManager);
      await runtimeManager.shutdownAll("detach");
      await eventSink.flush();
      await eventSink.dispose();
      await connection.shutdown();
      await desktopBrowserBroker.close();
      await pluginHostManager.shutdown();
      await options.closeMachineAuthProxy?.();
      await localApi?.close();
      connectTunnel.shutdown();
      await watchManager.shutdown();
      disposeParcelWatcherBackend();
      terminalDataSocket.close();
      await terminalManager.shutdownAll();
      terminalManager.dispose();
      machineEnvironment.replace([]);
    },
    onStart: async () => {
      options.logger.info(
        { dataDir: options.dataDir, serverUrl },
        "Host daemon connecting",
      );
      await runtimeManager.reconcileBridgeWorkers();
      const unitDefaults = defaultServerMoveServiceOptions();
      void ensureUnitOomPolicy({
        dataDir: options.dataDir,
        homeDir: unitDefaults.homeDir,
        platform: unitDefaults.platform,
        env: unitDefaults.env,
        runCommand: unitDefaults.runCommand,
        readCommandOutput: defaultCommandOutputReader,
      })
        .then((outcome) => {
          if (outcome === "migrated") {
            options.logger.info(
              {},
              "Added OOMPolicy=continue drop-in to the host daemon unit",
            );
          }
        })
        .catch((error: unknown) => {
          options.logger.warn(
            { ...runtimeErrorLogFields(error) },
            "Failed to bring the host daemon unit up to the current OOM policy",
          );
        });
      await connection.start();
    },
  });
  requestDaemonRestart = () => {
    sendServerMessage({ type: "daemon.restarting" });
    void daemon
      .shutdown("self-update", HOST_DAEMON_RESTART_EXIT_CODE)
      .catch((error) => {
        options.logger.error({ err: error }, "Self-update shutdown failed");
      });
  };
  requestMachineShutdown = async () => {
    await writeMachineSuspensionMarker(options.dataDir);
    sendServerMessage({ type: "machine.shutdown-ack" });
    await daemon.shutdown("machine-shutdown", 0);
  };
  requestServerMoveShutdown = (reason, exitCode) =>
    daemon.shutdown(reason, exitCode);
  void serverMove
    .updateServiceDefinition()
    .catch((error: unknown) => {
      options.logger.warn(
        { ...runtimeErrorLogFields(error) },
        "Failed to add the current OOM settings to the bb service definition",
      );
    })
    .then(() => serverMove.resumeActivation())
    .catch((error: unknown) => {
      options.logger.error(
        { ...runtimeErrorLogFields(error) },
        "Failed to resume the server move activation",
      );
    });
  connection.setSessionCloseHandler((reason) =>
    daemon.shutdown(`session-close:${reason}`, 0),
  );

  return {
    daemon,
    eventSink,
    localApi,
    runtimeManager,
    watchManager,
    connectTunnel,
    terminalManager,
    router,
    connection,
  };
}

const DETACH_NOTICE_TIMEOUT_MS = 1_000;

async function announceDetachedThreads(args: {
  connectionOpen: () => boolean;
  postDetachNotice: (threadIds: readonly string[]) => Promise<void>;
  threadIds: readonly string[];
  timeoutMs: number;
}): Promise<void> {
  if (args.threadIds.length === 0 || !args.connectionOpen()) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    args.postDetachNotice(args.threadIds),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, args.timeoutMs);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}
