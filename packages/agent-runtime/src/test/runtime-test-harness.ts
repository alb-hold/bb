import { mkdtempSync, readFileSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject, ProviderRecoveryKind } from "@bb/domain";
import { createAgentRuntime } from "../runtime.js";
import type {
  AgentRuntime,
  AgentRuntimeBridgeLaunch,
  AgentRuntimeExecutionOptions,
  AgentRuntimeOptions,
} from "../types.js";
export {
  waitForRuntimeState,
  waitForRuntimeThreadEvent,
  waitForThreadAgentMessageText,
  waitForThreadTurnCompleted,
  waitForThreadTurnStarted,
} from "./runtime-wait-helpers.js";

export const fullRuntimeOptions = {
  model: "test-model",
  serviceTier: "default",
  reasoningLevel: "medium",
  providerOptions: {},
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
} satisfies AgentRuntimeExecutionOptions;

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const prebuiltTestBridgeDir = fileURLToPath(
  new URL("../../dist/test-bridges/", import.meta.url),
);

export const scriptedEchoBridgeModulePath = join(
  prebuiltTestBridgeDir,
  "scripted-echo-provider.mjs",
);

export interface ScriptedEchoLaunchScript {
  startDelayMs?: number;
  startReleasePath?: string;
  turnStartResponseDelayMs?: number;
  turnStartErrorAfterMs?: number;
  steerResponseDelayMs?: number;
  steerFindsNewTurn?: boolean;
  exitBeforeTurnStartAckRequestNumbers?: number[];
  exitBeforeTurnStartAckExitCodes?: Record<string, number>;
  answerStartWithoutIdentity?: boolean;
  identityAfterResponse?: boolean;
  identityNotificationsBeforeTurn?: {
    threadId: string;
    providerThreadId: string;
    asDelta?: boolean;
  }[];
  completionIdentity?: string;
  archivedSession?: boolean;
  unarchiveFails?: boolean;
  exitAfterArchivedError?: boolean;
  discardFailsOnce?: boolean;
  crashOn?: string;
  exitAfter?: string;
  unsupportedMethods?: string[];
  failMethods?: {
    method: string;
    message: string;
    code?: number;
    times?: number;
    recovery?: { kind: ProviderRecoveryKind; retryable: boolean };
  }[];
  goalClearNotifyDelayMs?: number;
  goalClearReportsCleared?: boolean;
  swallowTurnStart?: boolean;
  sessionRestorable?: boolean;
  toolCallThreadIdHint?: string;
  recoveryThreadIdHint?: string;
  approvalEnforcedBy?: "runtime" | "provider";
  identifyProcess?: boolean;
  failStopForThreadIds?: string[];
  hangStopOnceForThreadIds?: string[];
  emitIdentityOnSigterm?: boolean;
  reconfiguresSkills?: boolean;
  acceptsHttpMcpServers?: boolean;
}

export interface CreateScriptedEchoLaunchOptions {
  pluginId?: string;
  digest?: string;
  scripted?: ScriptedEchoLaunchScript;
  providerOptions?: JsonObject;
  capabilities?: Partial<AgentRuntimeBridgeLaunch["capabilities"]>;
  modulePath?: string;
}

export function createScriptedEchoLaunch(
  options: CreateScriptedEchoLaunchOptions = {},
): AgentRuntimeBridgeLaunch {
  const pluginId = options.pluginId ?? "provider-scripted-echo";
  return {
    pluginId,
    dataDir: mkdtempSync(join(tmpdir(), `bb-${pluginId}-data-`)),
    source: {
      kind: "artifact",
      digest: options.digest ?? "scripted-echo",
      artifactPath: options.modulePath ?? scriptedEchoBridgeModulePath,
    },
    capabilities: {
      providerInstallation: false,
      supportsServiceTier: false,
      permissionModes: ["accept-edits", "auto", "full"],
      supportsThreadArchive: true,
      supportsThreadRename: true,
      fork: "checkpoint",
      ...options.capabilities,
    },
    providerOptions: {
      ...options.providerOptions,
      ...(options.scripted === undefined
        ? {}
        : { scripted: scriptToJson(options.scripted) }),
    },
    envPassthrough: [],
  };
}

function scriptToJson(script: ScriptedEchoLaunchScript): JsonObject {
  return JSON.parse(JSON.stringify(script)) as JsonObject;
}

export function scriptedEchoProcessEnv(
  script: ScriptedEchoLaunchScript,
): Record<string, string> {
  return { SCRIPTED_ECHO_OPTIONS: JSON.stringify(script) };
}

type SessionStartMethod =
  | "startThread"
  | "prepareThreadRewind"
  | "resumeThread";

type LaunchBearingMethod =
  | "ensureProvider"
  | "archiveThread"
  | "unarchiveThread"
  | "listModels"
  | "providerHealth"
  | "providerUsage"
  | "providerInstallationStatus"
  | "providerInstallationRun";

type WithDefaultBridgeLaunch<TMethod extends (args: never) => unknown> = (
  args: Omit<Parameters<TMethod>[0], "bridgeLaunch"> & {
    bridgeLaunch?: AgentRuntimeBridgeLaunch;
  },
) => ReturnType<TMethod>;

type WithDefaultSessionStart<TMethod extends (args: never) => unknown> = (
  args: Omit<
    Parameters<TMethod>[0],
    "bridgeLaunch" | "additionalDirectories" | "additionalWorkspaceWriteRoots"
  > & {
    bridgeLaunch?: AgentRuntimeBridgeLaunch;
    additionalDirectories?: readonly string[];
    additionalWorkspaceWriteRoots?: readonly string[];
  },
) => ReturnType<TMethod>;

export type LaunchBoundAgentRuntime = Omit<
  AgentRuntime,
  LaunchBearingMethod | SessionStartMethod
> & {
  [TMethod in LaunchBearingMethod]: WithDefaultBridgeLaunch<
    AgentRuntime[TMethod]
  >;
} & {
  [
    TMethod in Exclude<SessionStartMethod, "resumeThread">
  ]: WithDefaultSessionStart<AgentRuntime[TMethod]>;
} & {
  resumeThread: (
    args: Omit<
      Parameters<WithDefaultSessionStart<AgentRuntime["resumeThread"]>>[0],
      "providerThreadPrompted"
    > & { providerThreadPrompted?: boolean },
  ) => ReturnType<AgentRuntime["resumeThread"]>;
};

export function withBridgeLaunch(
  runtime: AgentRuntime,
  bridgeLaunch: AgentRuntimeBridgeLaunch,
): LaunchBoundAgentRuntime {
  return {
    ...runtime,
    ensureProvider: (args) => runtime.ensureProvider({ bridgeLaunch, ...args }),
    startThread: (args) =>
      runtime.startThread({
        bridgeLaunch,
        additionalDirectories: [],
        additionalWorkspaceWriteRoots: [],
        ...args,
      }),
    prepareThreadRewind: (args) =>
      runtime.prepareThreadRewind({
        bridgeLaunch,
        additionalDirectories: [],
        additionalWorkspaceWriteRoots: [],
        ...args,
      }),
    resumeThread: (args) =>
      runtime.resumeThread({
        bridgeLaunch,
        additionalDirectories: [],
        additionalWorkspaceWriteRoots: [],
        providerThreadPrompted: true,
        ...args,
      }),
    archiveThread: (args) => runtime.archiveThread({ bridgeLaunch, ...args }),
    unarchiveThread: (args) =>
      runtime.unarchiveThread({ bridgeLaunch, ...args }),
    listModels: (args) => runtime.listModels({ bridgeLaunch, ...args }),
    providerHealth: (args) => runtime.providerHealth({ bridgeLaunch, ...args }),
    providerUsage: (args) => runtime.providerUsage({ bridgeLaunch, ...args }),
    providerInstallationStatus: (args) =>
      runtime.providerInstallationStatus({ bridgeLaunch, ...args }),
    providerInstallationRun: (args) =>
      runtime.providerInstallationRun({ bridgeLaunch, ...args }),
  };
}

export interface CreateScriptedEchoRuntimeArgs {
  runtime: Omit<AgentRuntimeOptions, "onToolCall"> &
    Partial<Pick<AgentRuntimeOptions, "onToolCall">>;
  launch?: CreateScriptedEchoLaunchOptions;
}

export function createScriptedEchoRuntime(
  args: CreateScriptedEchoRuntimeArgs,
): LaunchBoundAgentRuntime {
  const runtime = createAgentRuntime({
    onToolCall: async () => ({ contentItems: [], success: true }),
    ...(args.launch?.modulePath === undefined
      ? { bridgeBundleDir: prebuiltTestBridgeDir }
      : {}),
    ...args.runtime,
  });
  return withBridgeLaunch(runtime, createScriptedEchoLaunch(args.launch));
}

export interface ScriptedEchoProcessLog {
  env: Record<string, string>;
  path: string;
  read(): string[];
}

export function createScriptedEchoProcessLog(): ScriptedEchoProcessLog {
  const path = join(
    mkdtempSync(join(tmpdir(), "bb-scripted-echo-process-log-")),
    "process.log",
  );
  return {
    env: { SCRIPTED_ECHO_PROCESS_LOG_PATH: path },
    path,
    read() {
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch {
        return [];
      }
      return raw.split("\n").filter((line) => line.length > 0);
    },
  };
}

export interface RecordedBridgeRequest {
  method: string;
  params: Record<string, unknown> | null;
}

export interface ScriptedEchoRequestRecord {
  env: Record<string, string>;
  path: string;
  read(): RecordedBridgeRequest[];
  last(method: string): RecordedBridgeRequest | undefined;
  waitFor(
    method: string,
    options?: { signal?: AbortSignal },
  ): Promise<RecordedBridgeRequest>;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export function createScriptedEchoRequestRecord(): ScriptedEchoRequestRecord {
  const recordDir = mkdtempSync(join(tmpdir(), "bb-scripted-echo-record-"));
  const path = join(recordDir, "requests.jsonl");
  const read = (): RecordedBridgeRequest[] => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
    return raw
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as RecordedBridgeRequest);
  };
  const last = (method: string): RecordedBridgeRequest | undefined => {
    const requests = read();
    for (let index = requests.length - 1; index >= 0; index -= 1) {
      if (requests[index]?.method === method) {
        return requests[index];
      }
    }
    return undefined;
  };
  const lastComplete = (method: string): RecordedBridgeRequest | undefined => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }
      throw error;
    }
    const completeLines = raw.split("\n");
    completeLines.pop();
    const requests = completeLines
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as RecordedBridgeRequest);
    for (let index = requests.length - 1; index >= 0; index -= 1) {
      if (requests[index]?.method === method) {
        return requests[index];
      }
    }
    return undefined;
  };
  return {
    env: { SCRIPTED_ECHO_RECORD_PATH: path },
    path,
    read,
    last,
    waitFor(method, options) {
      const abortReason = (): unknown =>
        options?.signal?.reason !== undefined
          ? options.signal.reason
          : new Error(`Aborted waiting for ${method}`);
      if (options?.signal?.aborted) {
        return Promise.reject(abortReason());
      }
      try {
        const existing = lastComplete(method);
        if (existing !== undefined) {
          return Promise.resolve(existing);
        }
      } catch (error) {
        return Promise.reject(error);
      }
      return new Promise<RecordedBridgeRequest>((resolve, reject) => {
        let settled = false;
        let watcherClosed = false;
        const watcher = watch(recordDir, () => {
          check();
        });
        watcher.unref();
        const cleanup = (): void => {
          options?.signal?.removeEventListener("abort", onAbort);
          if (!watcherClosed) {
            watcherClosed = true;
            watcher.close();
          }
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(abortReason());
        };
        const check = (): void => {
          if (settled) return;
          let found: RecordedBridgeRequest | undefined;
          try {
            found = lastComplete(method);
          } catch (error) {
            settled = true;
            cleanup();
            reject(error);
            return;
          }
          if (found !== undefined) {
            settled = true;
            cleanup();
            resolve(found);
          }
        };
        watcher.on("error", (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        });
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        check();
      });
    },
  };
}
