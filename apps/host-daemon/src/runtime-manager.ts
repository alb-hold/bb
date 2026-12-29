import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  BRIDGE_WORKER_REGISTRY_FORMAT_VERSION,
  createAgentRuntime,
  readBridgeWorkerEntries,
  reapDeadBridgeWorkers,
  retireBridgeWorker,
  writeBridgeWorkerEntry,
  type BridgeWorkerRegistryEntry,
  type AgentRuntime,
  type AgentRuntimeOptions,
  type AgentRuntimeSkillRoot,
  type AgentRuntimeProcessExitInfo,
  type BridgeLineDelivery,
  type ReapedIdleProviderSession,
  type RuntimeOpenBackgroundWork,
} from "@bb/agent-runtime";
import type { Logger } from "@bb/logger";
import { sliceUtf16Tail } from "@bb/text-utils";
import { type ThreadEvent, threadScope, turnScope } from "@bb/domain";
import type {
  HostDaemonActiveThread,
  HostDaemonLoadedEnvironment,
  HostDaemonInjectedSkillSource,
} from "@bb/host-daemon-contract";
import type {
  DataDirSkillsWatchError,
  HostWatcher,
  InjectedSkillsObservedChange,
} from "@bb/host-watcher";
import {
  provisionWorkspace,
  type HostWorkspace,
  type ProvisionWorkspaceArgs,
} from "@bb/host-workspace";
import {
  cleanupInjectedSkillStagingDirs,
  EMPTY_SKILL_CATALOG_HASH,
  stageInjectedSkillSources,
  type InjectedSkillsLogger,
} from "./injected-skills.js";
import {
  bridgeCapabilitiesSchema,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  type BridgeCapabilities,
} from "@bb/provider-bridge-protocol";
import { ASSEMBLER_GRAMMAR_VERSIONS } from "@bb/provider-bridge-protocol/assembler";
import {
  BRIDGE_SOCKET_MIN_ADOPTABLE_TRANSPORT_VERSION,
  BRIDGE_SOCKET_TRANSPORT_VERSION,
} from "@bb/provider-bridge-protocol/bridge-kit";
import {
  createProviderInstallationGate,
  PROVIDER_INSTALLATION_GATE_TTL_MS,
  type ProviderInstallationGate,
} from "./provider-installation-gate.js";
import type { SkillTreeTransport } from "./skill-trees.js";
import { userExecutableProcessOptions } from "./user-executable-env.js";
import { runInSerialLane } from "./serial-lane.js";
import { waitWhileProviderSignInRenews } from "./provider-sign-in-renewal.js";
import { z } from "zod";
import { WorkspaceError } from "bb-environment-provider-host/workspace-git";

type StopWatching = () => void | Promise<void>;

const STOP_WATCHING: StopWatching = () => undefined;
const PROVIDER_MAINTENANCE_WORKSPACE_DIR = "provider-maintenance-workspace";
const PROVIDER_MAINTENANCE_IDLE_TIMEOUT_MS = 60_000;
const SHARED_PROVIDER_MAINTENANCE_SLOT_KEY = "__shared__";
const PROVIDER_PROCESS_EXIT_DETAIL_MAX_LENGTH = 4000;

interface RuntimeSkillConfig {
  catalogHash: string;
  skillRoots: readonly AgentRuntimeSkillRoot[];
}

interface CreateEntryArgs extends Omit<
  EnsureEnvironmentArgs,
  "injectedSkillSources" | "targetThreadId"
> {
  provisionSignal: AbortSignal;
  skillConfig: RuntimeSkillConfig | null;
}

interface EnsureCompatibleEntryArgs {
  entry: RuntimeEntry;
  skillConfig: RuntimeSkillConfig | null;
  targetThreadId?: string;
}

interface ReplaceEntryForSkillCatalogArgs {
  entry: RuntimeEntry;
  skillConfig: RuntimeSkillConfig;
  targetThreadId?: string;
}

interface SkillCatalogConflictErrorArgs {
  environmentId: string;
  activeCatalogHash: string | null;
  requestedCatalogHash: string;
}

export class SkillCatalogConflictError extends Error {
  constructor(args: SkillCatalogConflictErrorArgs) {
    super(
      `Daemon bug: a command targeting no thread carried injected skill sources into busy environment ${args.environmentId} (active catalog ${args.activeCatalogHash ?? "none"}, requested ${args.requestedCatalogHash})`,
    );
    this.name = "SkillCatalogConflictError";
  }
}

function formatProviderProcessExitStatus(
  info: AgentRuntimeProcessExitInfo,
): string {
  if (info.signal) {
    return `signal ${info.signal}`;
  }
  if (info.code !== null) {
    return `code ${info.code}`;
  }
  return "unknown status";
}

function buildProviderProcessExitMessage(
  info: AgentRuntimeProcessExitInfo,
): string {
  if (info.code === null && !info.signal) {
    return `Provider "${info.providerId}" stopped unexpectedly; its exit status could not be read`;
  }
  return `Provider "${info.providerId}" exited unexpectedly with ${formatProviderProcessExitStatus(info)}`;
}

function buildProviderProcessExitDetail(
  info: AgentRuntimeProcessExitInfo,
): string | undefined {
  if (!info.stderr) {
    return undefined;
  }
  return `stderr:\n${sliceUtf16Tail(info.stderr, PROVIDER_PROCESS_EXIT_DETAIL_MAX_LENGTH)}`;
}

export interface RuntimeEntry {
  adoptionProtectedUntil: number | null;
  environmentId: string;
  runtime: AgentRuntime;
  shellEnvGeneration: number;
  skillCatalogHash: string | null;
  skillRoots: readonly AgentRuntimeSkillRoot[];
  retainedSkillCatalogHashes: Set<string>;
  workspace: HostWorkspace;
  workspaceWriteRoots: readonly string[];
  path: string;
  terminals: Set<string>;
}

export interface ResolveThreadWorkspaceRootsArgs {
  additionalWorkspaceFolders: readonly string[];
  entry: RuntimeEntry;
  threadId: string;
}

interface InjectedSkillsChangedNotification {
  changedPaths: string[];
  sourceType: InjectedSkillsObservedChange["sourceType"];
}

export interface EnsureEnvironmentArgs {
  environmentId: string;
  injectedSkillSources?: readonly HostDaemonInjectedSkillSource[];
  targetThreadId?: string;
  workspacePath?: string;
  provision?: ProvisionWorkspaceArgs;
}

interface CancelEnvironmentProvisionArgs {
  environmentId: string;
}

interface CancelEnvironmentProvisionResult {
  aborted: boolean;
}

interface RefreshEnvironmentWorkspaceArgs {
  environmentId: string;
  provision: ProvisionWorkspaceArgs;
  workspacePath: string;
}

export interface RuntimeManagerOptions {
  bridgeBundleDir?: AgentRuntimeOptions["bridgeBundleDir"];
  createRuntime?: (options: AgentRuntimeOptions) => AgentRuntime;
  dataDir?: string;
  dataDirSkillsRootPath?: string | null;
  skillTreeTransport?: SkillTreeTransport;
  hostWatcher?: HostWatcher;
  logger?: Pick<Logger, "debug" | "info" | "warn">;
  provisionWorkspace?: (
    options: ProvisionWorkspaceArgs,
  ) => Promise<HostWorkspace>;
  providerMaintenanceIdleTimeoutMs?: number;
  shellEnv?: AgentRuntimeOptions["shellEnv"];
  applyMachineEnvironment?: (
    shell: NonNullable<AgentRuntimeOptions["shellEnv"]>,
  ) => NonNullable<AgentRuntimeOptions["shellEnv"]>;
  onEvent?: (args: {
    environmentId: string;
    event: ThreadEvent;
    delivery?: BridgeLineDelivery;
  }) => void;
  threadStorageRootPath?: string | null;
  onInjectedSkillsChanged?: (args: InjectedSkillsChangedNotification) => void;
  onDataDirSkillsWatchError?: (args: {
    error: DataDirSkillsWatchError;
  }) => void;
  onInteractiveRequest?: AgentRuntimeOptions["onInteractiveRequest"];
  onToolCall?: AgentRuntimeOptions["onToolCall"];
  onStderr?: AgentRuntimeOptions["onStderr"];
  onProcessExit?: AgentRuntimeOptions["onProcessExit"];
}

export interface RuntimeManagerReapIdleProviderSessionsArgs {
  idleForMs: number;
  nowMs: number;
}

interface RuntimeManagerReapedIdleProviderSession extends ReapedIdleProviderSession {
  environmentId: string;
}

export interface RuntimeManagerReapIdleProviderSessionsResult {
  reapedSessions: RuntimeManagerReapedIdleProviderSession[];
}

type ReleaseThreadActiveTurnPolicy = "interrupt" | "keep";

interface ReleaseThreadFromOtherEnvironmentsResult {
  activeTurnEnvironmentIds: string[];
  providerCheckpointId: string | null;
  releasedEnvironmentIds: string[];
}

interface PendingEnvironmentProvision {
  abortController: AbortController;
  done: Promise<unknown>;
}

interface ProviderMaintenanceRuntimeSlot {
  key: string;
  runtime: Promise<AgentRuntime>;
  activeRequests: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const FNM_MULTISHELL_PATH_ENTRY = /([\\/]fnm_multishells[\\/])[^\\/]+/;

function comparableShellEnvValue(key: string, value: string): string {
  if (key !== "PATH") return value;
  return value
    .split(path.delimiter)
    .map((entry) => entry.replace(FNM_MULTISHELL_PATH_ENTRY, "$1*"))
    .join(path.delimiter);
}

function shellEnvEquals(
  left: NonNullable<AgentRuntimeOptions["shellEnv"]>,
  right: NonNullable<AgentRuntimeOptions["shellEnv"]>,
): boolean {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }
  return leftEntries.every(([key, value]) => {
    const rightValue = right[key];
    return (
      rightValue !== undefined &&
      comparableShellEnvValue(key, value) ===
        comparableShellEnvValue(key, rightValue)
    );
  });
}

function providerProcessEnvFromShellEnv(
  shellEnv: NonNullable<AgentRuntimeOptions["shellEnv"]>,
): Record<string, string> | null {
  const env: Record<string, string> = {};
  if (shellEnv.PATH) {
    env.PATH = shellEnv.PATH;
  }
  const recordDir = process.env.BB_PROVIDER_BRIDGE_RECORD_DIR;
  if (recordDir) {
    env.BB_PROVIDER_BRIDGE_RECORD_DIR = recordDir;
  }
  return Object.keys(env).length > 0 ? env : null;
}

export class RuntimeManager {
  private readonly createRuntime;
  private readonly hostWatcher;
  private readonly provisionWorkspace;
  private baseShellEnv;
  private shellEnvGeneration = 0;
  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly pendingEntries = new Map<string, Promise<RuntimeEntry>>();
  private readonly pendingEnvironmentEnsures = new Map<
    string,
    Promise<RuntimeEntry>
  >();
  private readonly pendingCatalogHashes = new Map<string, string>();
  private readonly pendingEnvironmentProvisions = new Map<
    string,
    PendingEnvironmentProvision
  >();
  private readonly pendingWorkspaceRefreshes = new Map<
    string,
    Promise<HostWorkspace>
  >();
  private readonly inFlightThreadCommandsByEnvironmentId = new Map<
    string,
    Map<string, number>
  >();
  private readonly inFlightThreadCommandCompletionsByEnvironmentId = new Map<
    string,
    Map<string, Set<Promise<void>>>
  >();
  private readonly threadControlTails = new Map<string, Promise<void>>();
  private readonly providerMaintenanceSlots = new Map<
    string,
    ProviderMaintenanceRuntimeSlot
  >();
  private readonly pendingMaintenanceShutdowns = new Set<Promise<void>>();
  private readonly retiredProviderMaintenanceSlots =
    new Set<ProviderMaintenanceRuntimeSlot>();
  private runtimesClosed = false;
  private readonly adoptingThreadIds = new Set<string>();
  private readonly adoptedBridgeThreads: {
    threadId: string;
    activeTurnId: string | null;
    runtime: AgentRuntime;
  }[] = [];
  private adoptionSettled = settledAdoptionGate();

  readonly providerInstallationGate: ProviderInstallationGate;
  private stopWatchingDataDirSkillsRoot: StopWatching = STOP_WATCHING;

  constructor(private readonly options: RuntimeManagerOptions = {}) {
    this.createRuntime = options.createRuntime ?? createAgentRuntime;
    this.hostWatcher = options.hostWatcher;
    this.provisionWorkspace = options.provisionWorkspace ?? provisionWorkspace;
    this.baseShellEnv = { ...(options.shellEnv ?? {}) };
    this.providerInstallationGate = createProviderInstallationGate({
      ttlMs: PROVIDER_INSTALLATION_GATE_TTL_MS,
    });
    this.ensureDataDirSkillsWatcher();
  }

  async resolveThreadWorkspaceRoots(
    args: ResolveThreadWorkspaceRootsArgs,
  ): Promise<{
    additionalWorkspaceWriteRoots: string[];
    additionalDirectories: string[];
  }> {
    for (const folderPath of args.additionalWorkspaceFolders) {
      if (!path.isAbsolute(folderPath)) {
        throw new WorkspaceError(
          "invalid_path",
          `Extra folder must be an absolute path: ${folderPath}`,
        );
      }
    }
    const folderGitRoots = await Promise.all(
      args.additionalWorkspaceFolders.map((folderPath) =>
        this.folderGitWriteRoots(folderPath),
      ),
    );
    const threadStorageRootPath = this.options.threadStorageRootPath;
    const threadStoragePath = threadStorageRootPath
      ? path.join(threadStorageRootPath, args.threadId)
      : null;
    if (threadStoragePath) {
      await mkdir(threadStoragePath, { recursive: true });
    }
    const additionalDirectories = [
      ...new Set([
        ...args.additionalWorkspaceFolders,
        ...(threadStoragePath ? [threadStoragePath] : []),
      ]),
    ];
    return {
      additionalWorkspaceWriteRoots: [
        ...new Set([
          ...args.entry.workspaceWriteRoots,
          ...additionalDirectories,
          ...folderGitRoots.flat(),
        ]),
      ],
      additionalDirectories,
    };
  }

  private async folderGitWriteRoots(folderPath: string): Promise<string[]> {
    try {
      const folder = await this.provisionHostWorkspace({ path: folderPath });
      return await folder.getAdditionalWorkspaceWriteRoots();
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "path_not_found") {
        return [];
      }
      throw error;
    }
  }

  get(environmentId: string): RuntimeEntry | undefined {
    return this.entries.get(environmentId);
  }

  hasPendingEnvironmentProvision(environmentId: string): boolean {
    return this.pendingEnvironmentProvisions.has(environmentId);
  }

  async getOrAwait(environmentId: string): Promise<RuntimeEntry | undefined> {
    const existing = this.entries.get(environmentId);
    if (existing) {
      return existing;
    }

    const pending = this.pendingEntries.get(environmentId);
    if (pending) {
      return pending;
    }

    return undefined;
  }

  private enqueueThreadControl<T>(
    threadId: string,
    work: () => T | PromiseLike<T>,
  ): Promise<T> {
    return runInSerialLane(this.threadControlTails, threadId, work);
  }

  async releaseThreadFromOtherEnvironments(args: {
    activeTurn: ReleaseThreadActiveTurnPolicy;
    environmentId: string;
    threadId: string;
  }): Promise<ReleaseThreadFromOtherEnvironmentsResult> {
    await this.waitForThreadCommandsInOtherEnvironments(args);
    return this.enqueueThreadControl(args.threadId, () =>
      this.releaseThreadFromOtherEnvironmentsOnce(args),
    );
  }

  private async waitForThreadCommandsInOtherEnvironments(args: {
    environmentId: string;
    threadId: string;
  }): Promise<void> {
    for (;;) {
      const inFlightOldCommands = [
        ...this.inFlightThreadCommandCompletionsByEnvironmentId.entries(),
      ].flatMap(([environmentId, commandsByThreadId]) =>
        environmentId === args.environmentId
          ? []
          : [...(commandsByThreadId.get(args.threadId) ?? [])],
      );
      if (inFlightOldCommands.length === 0) {
        return;
      }
      await Promise.all(inFlightOldCommands);
    }
  }

  private async releaseThreadFromOtherEnvironmentsOnce(args: {
    activeTurn: ReleaseThreadActiveTurnPolicy;
    environmentId: string;
    threadId: string;
  }): Promise<ReleaseThreadFromOtherEnvironmentsResult> {
    const staleEntries = [...this.entries.values()].filter(
      (entry) =>
        entry.environmentId !== args.environmentId &&
        entry.runtime.hasThread(args.threadId),
    );
    const keptEntries =
      args.activeTurn === "interrupt"
        ? []
        : staleEntries.filter(
            (entry) => entry.runtime.getActiveTurnId(args.threadId) !== null,
          );
    const releasedEntries = staleEntries.filter(
      (entry) => !keptEntries.includes(entry),
    );

    const stopResults = await Promise.all(
      releasedEntries.map((entry) =>
        entry.runtime.stopThread({ threadId: args.threadId }),
      ),
    );
    const providerCheckpointIds = new Set(
      stopResults.flatMap((result) =>
        result.providerCheckpointId === null
          ? []
          : [result.providerCheckpointId],
      ),
    );
    return {
      activeTurnEnvironmentIds: keptEntries.map((entry) => entry.environmentId),
      providerCheckpointId:
        providerCheckpointIds.size === 1
          ? (providerCheckpointIds.values().next().value ?? null)
          : null,
      releasedEnvironmentIds: releasedEntries.map(
        (entry) => entry.environmentId,
      ),
    };
  }

  listThreadOwnerEntries(threadId: string): RuntimeEntry[] {
    return [...this.entries.values()].filter((entry) =>
      entry.runtime.hasThread(threadId),
    );
  }

  markTerminalActive(environmentId: string, terminalId: string): void {
    this.entries.get(environmentId)?.terminals.add(terminalId);
  }

  markTerminalInactive(environmentId: string, terminalId: string): void {
    this.entries.get(environmentId)?.terminals.delete(terminalId);
  }

  async retainEnvironmentForThreadCommand(
    environmentId: string,
    threadId: string,
  ): Promise<() => void> {
    return this.enqueueThreadControl(threadId, () => {
      const commandsByThreadId =
        this.inFlightThreadCommandsByEnvironmentId.get(environmentId) ??
        new Map<string, number>();
      commandsByThreadId.set(
        threadId,
        (commandsByThreadId.get(threadId) ?? 0) + 1,
      );
      this.inFlightThreadCommandsByEnvironmentId.set(
        environmentId,
        commandsByThreadId,
      );

      let resolveCompletion!: () => void;
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      const completionsByThreadId =
        this.inFlightThreadCommandCompletionsByEnvironmentId.get(
          environmentId,
        ) ?? new Map<string, Set<Promise<void>>>();
      const completions =
        completionsByThreadId.get(threadId) ?? new Set<Promise<void>>();
      completions.add(completion);
      completionsByThreadId.set(threadId, completions);
      this.inFlightThreadCommandCompletionsByEnvironmentId.set(
        environmentId,
        completionsByThreadId,
      );

      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;

        const activeCommands =
          this.inFlightThreadCommandsByEnvironmentId.get(environmentId);
        if (activeCommands) {
          const count = activeCommands.get(threadId) ?? 0;
          if (count <= 1) {
            activeCommands.delete(threadId);
          } else {
            activeCommands.set(threadId, count - 1);
          }
          if (activeCommands.size === 0) {
            this.inFlightThreadCommandsByEnvironmentId.delete(environmentId);
          }
        }

        const activeCompletions =
          this.inFlightThreadCommandCompletionsByEnvironmentId.get(
            environmentId,
          );
        const threadCompletions = activeCompletions?.get(threadId);
        threadCompletions?.delete(completion);
        if (threadCompletions?.size === 0) {
          activeCompletions?.delete(threadId);
        }
        if (activeCompletions?.size === 0) {
          this.inFlightThreadCommandCompletionsByEnvironmentId.delete(
            environmentId,
          );
        }
        resolveCompletion();
      };
    });
  }

  listActiveThreads(): HostDaemonActiveThread[] {
    const activeThreads: HostDaemonActiveThread[] = [];
    for (const entry of this.entries.values()) {
      for (const threadId of entry.runtime.getLiveThreadIds()) {
        activeThreads.push({
          threadId,
        });
      }
    }
    return activeThreads;
  }

  listOpenBackgroundWork(): RuntimeOpenBackgroundWork[] {
    return [...this.entries.values()].flatMap((entry) =>
      entry.runtime.listOpenBackgroundWork(),
    );
  }

  hasOpenBackgroundWork(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.runtime.hasOpenBackgroundWork()) return true;
    }
    return false;
  }

  listLoadedWorkspacePaths(): string[] {
    return [...this.entries.values()].map((entry) => entry.path);
  }

  listLoadedEnvironments(): HostDaemonLoadedEnvironment[] {
    return [...this.entries.keys()].map((environmentId) => ({
      environmentId,
    }));
  }

  async reapIdleProviderSessions(
    args: RuntimeManagerReapIdleProviderSessionsArgs,
  ): Promise<RuntimeManagerReapIdleProviderSessionsResult> {
    await this.deferWhileProviderSignInRenews("idle-provider-session-reaped");
    const reapedSessions: RuntimeManagerReapedIdleProviderSession[] = [];
    for (const entry of this.entries.values()) {
      const result = await entry.runtime.reapIdleProviderSessions({
        ...args,
        runThreadExclusive: (threadId, work) =>
          this.enqueueThreadControl(threadId, () => {
            if (this.entryHasInFlightThreadCommand(entry, threadId)) {
              return null;
            }
            return work();
          }),
      });
      for (const session of result.reapedSessions) {
        reapedSessions.push({
          ...session,
          environmentId: entry.environmentId,
        });
      }
    }
    return { reapedSessions };
  }

  getShellEnv(): NonNullable<AgentRuntimeOptions["shellEnv"]> {
    return (
      this.options.applyMachineEnvironment?.(this.baseShellEnv) ?? {
        ...this.baseShellEnv,
      }
    );
  }

  async replaceBaseShellEnv(
    shellEnv: NonNullable<AgentRuntimeOptions["shellEnv"]>,
  ): Promise<void> {
    if (shellEnvEquals(this.baseShellEnv, shellEnv)) {
      return;
    }

    this.baseShellEnv = { ...shellEnv };
    this.shellEnvGeneration += 1;
    this.providerInstallationGate.clear();
    await this.retireProviderMaintenanceRuntime();
    await this.evictIdleRuntimeEntries();
  }

  private getInjectedSkillsLogger(): InjectedSkillsLogger | undefined {
    return this.options.logger;
  }

  private async resolveRuntimeSkillConfig(
    args: EnsureEnvironmentArgs,
  ): Promise<RuntimeSkillConfig | null> {
    if (args.injectedSkillSources === undefined) {
      return null;
    }
    if (args.injectedSkillSources.length === 0) {
      return {
        catalogHash: EMPTY_SKILL_CATALOG_HASH,
        skillRoots: [],
      };
    }
    if (!this.options.dataDir) {
      throw new Error("Runtime skill staging requires a host dataDir");
    }
    return stageInjectedSkillSources({
      workspacePath:
        args.workspacePath ??
        this.entries.get(args.environmentId)?.path ??
        null,
      dataDir: this.options.dataDir,
      injectedSkillSources: args.injectedSkillSources,
      ...(this.options.skillTreeTransport !== undefined
        ? { skillTreeTransport: this.options.skillTreeTransport }
        : {}),
      logger: this.getInjectedSkillsLogger(),
    });
  }

  private entryHasActiveRuntimeWork(entry: RuntimeEntry): boolean {
    return (
      this.isAdoptionProtected(entry) ||
      entry.terminals.size > 0 ||
      entry.runtime.getLiveThreadIds().length > 0 ||
      entry.runtime.hasOpenBackgroundWork()
    );
  }

  private isAdoptionProtected(entry: RuntimeEntry): boolean {
    if (entry.adoptionProtectedUntil === null) return false;
    if (Date.now() < entry.adoptionProtectedUntil) return true;
    entry.adoptionProtectedUntil = null;
    this.options.logger?.info(
      { environmentId: entry.environmentId },
      "Adopted environment runtime is evictable again; its adoption hold has expired",
    );
    return false;
  }

  private hasInFlightThreadCommand(
    entry: RuntimeEntry,
    excludingThreadId?: string,
  ): boolean {
    const commandsByThreadId = this.inFlightThreadCommandsByEnvironmentId.get(
      entry.environmentId,
    );
    if (!commandsByThreadId) {
      return false;
    }
    return [...commandsByThreadId.keys()].some(
      (threadId) => threadId !== excludingThreadId,
    );
  }

  private entryHasInFlightThreadCommand(
    entry: RuntimeEntry,
    threadId: string,
  ): boolean {
    return (
      this.inFlightThreadCommandsByEnvironmentId
        .get(entry.environmentId)
        ?.has(threadId) ?? false
    );
  }

  private entryHasActiveEnvironmentWork(entry: RuntimeEntry): boolean {
    return (
      this.entryHasActiveRuntimeWork(entry) ||
      this.hasInFlightThreadCommand(entry)
    );
  }

  private async cleanupUnusedInjectedSkillStagingDirs(
    pendingCatalogHashes: readonly string[],
  ): Promise<void> {
    if (!this.options.dataDir) {
      return;
    }
    try {
      await cleanupInjectedSkillStagingDirs({
        dataDir: this.options.dataDir,
        keepCatalogHashes: [
          ...pendingCatalogHashes,
          ...this.pendingCatalogHashes.values(),
          ...[...this.entries.values()].flatMap((entry) => [
            ...entry.retainedSkillCatalogHashes,
          ]),
        ],
        logger: this.getInjectedSkillsLogger(),
      });
    } catch (error) {
      this.options.logger?.warn(
        {
          reason:
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : "Unable to clean injected skill staging directories",
        },
        "Failed to clean injected skill staging directories",
      );
    }
  }

  private async replaceEntryForSkillCatalog(
    args: ReplaceEntryForSkillCatalogArgs,
  ): Promise<void> {
    await this.deferWhileProviderSignInRenews("skill-catalog-replaced");
    if (
      this.entryHasActiveRuntimeWork(args.entry) ||
      this.hasInFlightThreadCommand(args.entry, args.targetThreadId)
    ) {
      throw new SkillCatalogConflictError({
        environmentId: args.entry.environmentId,
        activeCatalogHash: args.entry.skillCatalogHash,
        requestedCatalogHash: args.skillConfig.catalogHash,
      });
    }

    this.entries.delete(args.entry.environmentId);
    await this.stopRuntimeEntry(args.entry, "skill-catalog-replaced");
    await this.cleanupUnusedInjectedSkillStagingDirs([
      args.skillConfig.catalogHash,
    ]);
  }

  private async applySkillCatalogInPlace(
    entry: RuntimeEntry,
    skillConfig: RuntimeSkillConfig,
  ): Promise<boolean> {
    const result = await entry.runtime.reconfigureSkillRoots({
      skillRoots: skillConfig.skillRoots,
    });
    if (!result.appliedToEveryProvider) {
      return false;
    }
    const previousCatalogHash = entry.skillCatalogHash;
    entry.retainedSkillCatalogHashes.clear();
    if (previousCatalogHash !== null) {
      entry.retainedSkillCatalogHashes.add(previousCatalogHash);
    }
    entry.retainedSkillCatalogHashes.add(skillConfig.catalogHash);
    entry.skillCatalogHash = skillConfig.catalogHash;
    entry.skillRoots = skillConfig.skillRoots;
    await this.cleanupUnusedInjectedSkillStagingDirs([skillConfig.catalogHash]);
    return true;
  }

  private async ensureCompatibleEntry(
    args: EnsureCompatibleEntryArgs,
  ): Promise<RuntimeEntry | null> {
    if (
      args.entry.shellEnvGeneration !== this.shellEnvGeneration &&
      !this.entryHasActiveRuntimeWork(args.entry) &&
      !this.hasInFlightThreadCommand(args.entry, args.targetThreadId)
    ) {
      this.entries.delete(args.entry.environmentId);
      await args.entry.runtime.shutdown();
      await this.cleanupUnusedInjectedSkillStagingDirs(
        args.skillConfig ? [args.skillConfig.catalogHash] : [],
      );
      return null;
    }

    if (
      args.skillConfig === null ||
      args.entry.skillCatalogHash === args.skillConfig.catalogHash ||
      (args.entry.skillCatalogHash === null &&
        args.skillConfig.skillRoots.length === 0)
    ) {
      return args.entry;
    }

    if (await this.applySkillCatalogInPlace(args.entry, args.skillConfig)) {
      return args.entry;
    }

    if (
      args.targetThreadId !== undefined &&
      (this.entryHasActiveRuntimeWork(args.entry) ||
        this.hasInFlightThreadCommand(args.entry, args.targetThreadId))
    ) {
      args.entry.retainedSkillCatalogHashes.add(args.skillConfig.catalogHash);
      return {
        ...args.entry,
        skillCatalogHash: args.skillConfig.catalogHash,
        skillRoots: args.skillConfig.skillRoots,
      };
    }

    await this.replaceEntryForSkillCatalog({
      entry: args.entry,
      skillConfig: args.skillConfig,
      ...(args.targetThreadId !== undefined
        ? { targetThreadId: args.targetThreadId }
        : {}),
    });
    return null;
  }

  async invalidateProviderMaintenanceRuntime(): Promise<void> {
    this.providerInstallationGate.clear();
    try {
      await this.retireProviderMaintenanceRuntime();
    } catch (error) {
      this.options.logger?.warn(
        { err: error },
        "Failed to shut down provider maintenance runtime during invalidation",
      );
    }
  }

  private async retireProviderMaintenanceSlot(
    slot: ProviderMaintenanceRuntimeSlot,
  ): Promise<void> {
    this.clearProviderMaintenanceSlotIdleTimer(slot);
    if (this.providerMaintenanceSlots.get(slot.key) === slot) {
      this.providerMaintenanceSlots.delete(slot.key);
    }
    if (slot.activeRequests > 0) {
      this.retiredProviderMaintenanceSlots.add(slot);
      return;
    }
    await this.shutdownProviderMaintenanceSlot(slot);
  }

  private async retireProviderMaintenanceRuntime(): Promise<void> {
    const slots = [...this.providerMaintenanceSlots.values()];
    this.providerMaintenanceSlots.clear();
    const shutdowns: Promise<void>[] = [];
    for (const slot of slots) {
      this.clearProviderMaintenanceSlotIdleTimer(slot);
      if (slot.activeRequests > 0) {
        this.retiredProviderMaintenanceSlots.add(slot);
      } else {
        shutdowns.push(this.shutdownProviderMaintenanceSlot(slot));
      }
    }
    await Promise.all(shutdowns);
  }

  private async shutdownProviderMaintenanceSlot(
    slot: ProviderMaintenanceRuntimeSlot,
  ): Promise<void> {
    const stopped = slot.runtime
      .catch(() => null)
      .then((runtime) => runtime?.shutdown());
    this.pendingMaintenanceShutdowns.add(stopped);
    try {
      await stopped;
    } finally {
      this.pendingMaintenanceShutdowns.delete(stopped);
    }
  }

  private async shutdownAllProviderMaintenanceRuntimes(): Promise<void> {
    const slots = [
      ...this.providerMaintenanceSlots.values(),
      ...this.retiredProviderMaintenanceSlots,
    ];
    for (const slot of slots) {
      this.clearProviderMaintenanceSlotIdleTimer(slot);
    }
    this.providerMaintenanceSlots.clear();
    this.retiredProviderMaintenanceSlots.clear();
    await Promise.all([
      ...this.pendingMaintenanceShutdowns,
      ...slots.map((slot) => this.shutdownProviderMaintenanceSlot(slot)),
    ]);
  }

  private clearProviderMaintenanceSlotIdleTimer(
    slot: ProviderMaintenanceRuntimeSlot,
  ): void {
    if (slot.idleTimer === null) return;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }

  private releaseIdleProviderMaintenanceSlot(
    slot: ProviderMaintenanceRuntimeSlot,
  ): void {
    if (this.retiredProviderMaintenanceSlots.delete(slot)) {
      void this.shutdownProviderMaintenanceSlot(slot).catch((error) => {
        this.options.logger?.warn(
          { err: error },
          "Failed to shut down retired provider maintenance runtime",
        );
      });
      return;
    }
    if (this.providerMaintenanceSlots.get(slot.key) !== slot) return;

    this.clearProviderMaintenanceSlotIdleTimer(slot);
    const timeoutMs =
      this.options.providerMaintenanceIdleTimeoutMs ??
      PROVIDER_MAINTENANCE_IDLE_TIMEOUT_MS;
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      if (
        this.providerMaintenanceSlots.get(slot.key) !== slot ||
        slot.activeRequests > 0
      ) {
        return;
      }
      void this.deferWhileProviderSignInRenews("provider-maintenance-idle")
        .then(() => {
          if (
            this.providerMaintenanceSlots.get(slot.key) === slot &&
            slot.activeRequests === 0
          )
            return this.retireProviderMaintenanceSlot(slot);
        })
        .catch((error) => {
          this.options.logger?.warn(
            { err: error },
            "Failed to shut down idle provider maintenance runtime",
          );
        });
    }, timeoutMs);
    slot.idleTimer.unref();
  }

  private async deferWhileProviderSignInRenews(reason: string): Promise<void> {
    const outcome = await waitWhileProviderSignInRenews(this.baseShellEnv);
    if (outcome !== "clear") {
      this.options.logger?.info(
        { reason, outcome },
        "Deferred stopping provider work while a provider sign-in renewal was in progress",
      );
    }
  }

  private async stopRuntimeEntry(
    entry: RuntimeEntry,
    reason: string,
  ): Promise<void> {
    const bridgeWorkers =
      this.options.dataDir === undefined
        ? []
        : readBridgeWorkerEntries(
            bridgeWorkerDirForDataDir(this.options.dataDir),
          )
            .entries.filter(
              (worker) => worker.environmentId === entry.environmentId,
            )
            .map((worker) => ({ id: worker.id, pid: worker.pid }));
    this.options.logger?.info(
      { environmentId: entry.environmentId, reason, bridgeWorkers },
      "Stopping environment runtime and its provider bridge workers",
    );
    await entry.runtime.shutdown();
  }

  private async evictIdleRuntimeEntries(): Promise<void> {
    await this.deferWhileProviderSignInRenews(
      "idle-after-shell-environment-change",
    );
    const idleEntries = [...this.entries.values()].filter(
      (entry) => !this.entryHasActiveEnvironmentWork(entry),
    );

    for (const entry of idleEntries) {
      this.entries.delete(entry.environmentId);
    }

    await Promise.all(
      idleEntries.map((entry) =>
        this.stopRuntimeEntry(entry, "idle-after-shell-environment-change"),
      ),
    );
    await this.cleanupUnusedInjectedSkillStagingDirs([]);
  }

  private currentProviderMaintenanceSlot(args: {
    dataDir: string;
    providerId?: string;
  }): ProviderMaintenanceRuntimeSlot {
    const key = args.providerId ?? SHARED_PROVIDER_MAINTENANCE_SLOT_KEY;
    const existing = this.providerMaintenanceSlots.get(key);
    if (existing) {
      return existing;
    }
    const slot: ProviderMaintenanceRuntimeSlot = {
      key,
      runtime: Promise.resolve().then(() =>
        this.createProviderMaintenanceRuntime(args, slot),
      ),
      activeRequests: 0,
      idleTimer: null,
    };
    slot.runtime.catch(() => {
      if (this.providerMaintenanceSlots.get(key) === slot) {
        this.clearProviderMaintenanceSlotIdleTimer(slot);
        this.providerMaintenanceSlots.delete(key);
      }
    });
    this.providerMaintenanceSlots.set(key, slot);
    return slot;
  }

  async ensureProviderMaintenanceRuntime(args: {
    dataDir: string;
    providerId?: string;
  }): Promise<AgentRuntime> {
    return this.currentProviderMaintenanceSlot(args).runtime;
  }

  async withProviderMaintenanceRuntime<TResult>(
    args: { dataDir: string; providerId?: string },
    request: (runtime: AgentRuntime) => Promise<TResult>,
  ): Promise<TResult> {
    const slot = this.currentProviderMaintenanceSlot(args);
    this.clearProviderMaintenanceSlotIdleTimer(slot);
    slot.activeRequests += 1;
    try {
      return await request(await slot.runtime);
    } finally {
      slot.activeRequests -= 1;
      if (slot.activeRequests === 0) {
        this.releaseIdleProviderMaintenanceSlot(slot);
      }
    }
  }

  async ensureEnvironment(args: EnsureEnvironmentArgs): Promise<RuntimeEntry> {
    if (this.runtimesClosed) {
      throw new Error("Host daemon runtimes are shutting down");
    }
    const pending = this.pendingEnvironmentEnsures.get(args.environmentId);
    if (pending) {
      await pending;
      return this.ensureEnvironment(args);
    }

    const ensure = this.ensureEnvironmentOnce(args).finally(() => {
      if (this.pendingEnvironmentEnsures.get(args.environmentId) === ensure) {
        this.pendingEnvironmentEnsures.delete(args.environmentId);
      }
    });
    this.pendingEnvironmentEnsures.set(args.environmentId, ensure);
    return ensure;
  }

  private async ensureEnvironmentOnce(
    args: EnsureEnvironmentArgs,
  ): Promise<RuntimeEntry> {
    const skillConfig = await this.resolveRuntimeSkillConfig(args);
    const existing = this.entries.get(args.environmentId);
    if (existing) {
      const compatible = await this.ensureCompatibleEntry({
        entry: existing,
        skillConfig,
        ...(args.targetThreadId !== undefined
          ? { targetThreadId: args.targetThreadId }
          : {}),
      });
      if (compatible) {
        return compatible;
      }
    }

    const pending = this.pendingEntries.get(args.environmentId);
    if (pending) {
      const entry = await pending;
      const compatible = await this.ensureCompatibleEntry({
        entry,
        skillConfig,
        ...(args.targetThreadId !== undefined
          ? { targetThreadId: args.targetThreadId }
          : {}),
      });
      if (compatible) {
        return compatible;
      }
    }

    const pendingProvision = this.createPendingEnvironmentProvision(
      args.environmentId,
    );
    const creation = Promise.resolve()
      .then(() =>
        this.createEntry({
          ...args,
          provisionSignal: pendingProvision.abortController.signal,
          skillConfig,
        }),
      )
      .then((entry) => {
        this.entries.set(args.environmentId, entry);
        return entry;
      })
      .finally(() => {
        this.pendingEntries.delete(args.environmentId);
        this.pendingCatalogHashes.delete(args.environmentId);
        this.clearPendingEnvironmentProvision(
          args.environmentId,
          pendingProvision,
        );
      });
    pendingProvision.done = creation;
    this.pendingEntries.set(args.environmentId, creation);
    if (skillConfig !== null) {
      this.pendingCatalogHashes.set(
        args.environmentId,
        skillConfig.catalogHash,
      );
    }

    return creation;
  }

  async refreshEnvironmentWorkspace(
    args: RefreshEnvironmentWorkspaceArgs,
  ): Promise<HostWorkspace> {
    const pending = this.pendingWorkspaceRefreshes.get(args.environmentId);
    if (pending) {
      return pending;
    }

    const refresh = this.refreshEnvironmentWorkspaceOnce(args).finally(() => {
      if (this.pendingWorkspaceRefreshes.get(args.environmentId) === refresh) {
        this.pendingWorkspaceRefreshes.delete(args.environmentId);
      }
    });
    this.pendingWorkspaceRefreshes.set(args.environmentId, refresh);
    return refresh;
  }

  private async refreshEnvironmentWorkspaceOnce(
    args: RefreshEnvironmentWorkspaceArgs,
  ): Promise<HostWorkspace> {
    const entry = await this.getOrAwait(args.environmentId);
    if (entry && entry.path !== args.workspacePath) {
      throw new Error(
        `Cannot refresh environment ${args.environmentId} at ${args.workspacePath}; it is bound to ${entry.path}`,
      );
    }

    const workspace = await this.provisionHostWorkspace(args.provision);
    if (workspace.path !== args.workspacePath) {
      throw new Error(
        `Folder refresh for ${args.environmentId} returned ${workspace.path}, not ${args.workspacePath}`,
      );
    }
    if (entry) {
      entry.workspace = workspace;
    }
    return workspace;
  }

  async cancelEnvironmentProvision(
    args: CancelEnvironmentProvisionArgs,
  ): Promise<CancelEnvironmentProvisionResult> {
    const pending = this.pendingEnvironmentProvisions.get(args.environmentId);
    if (!pending) {
      return { aborted: false };
    }

    pending.abortController.abort(
      new WorkspaceError(
        "provision_cancelled",
        "Environment provisioning was cancelled",
      ),
    );
    return { aborted: true };
  }

  private createPendingEnvironmentProvision(
    environmentId: string,
  ): PendingEnvironmentProvision {
    const pending: PendingEnvironmentProvision = {
      abortController: new AbortController(),
      done: Promise.resolve(),
    };
    this.pendingEnvironmentProvisions.set(environmentId, pending);
    return pending;
  }

  private clearPendingEnvironmentProvision(
    environmentId: string,
    pending: PendingEnvironmentProvision,
  ): void {
    if (this.pendingEnvironmentProvisions.get(environmentId) === pending) {
      this.pendingEnvironmentProvisions.delete(environmentId);
    }
  }

  private async shutDownEntry(
    environmentId: string,
  ): Promise<RuntimeEntry | undefined> {
    const existing = this.entries.get(environmentId);
    const pending = this.pendingEntries.get(environmentId);
    let entry = existing;
    if (!entry && pending) {
      try {
        entry = await pending;
      } catch {
        entry = undefined;
      }
    }

    if (!entry) {
      return undefined;
    }

    this.entries.delete(environmentId);
    await this.stopRuntimeEntry(entry, "environment-forgotten");
    return entry;
  }

  async forgetEnvironment(environmentId: string): Promise<void> {
    const entry = await this.shutDownEntry(environmentId);
    if (!entry) {
      return;
    }
    await this.cleanupUnusedInjectedSkillStagingDirs([]);
  }

  async reconcileBridgeWorkers(): Promise<void> {
    if (this.options.dataDir === undefined) return;
    const dir = bridgeWorkerDirForDataDir(this.options.dataDir);
    const { live, reaped, retirable } = await reapDeadBridgeWorkers(dir);
    const normalizedLive = live.map((entry) =>
      migrateLegacyBridgeWorkerEntry(dir, entry),
    );
    const adoptable = normalizedLive.filter(isAdoptableBridgeWorker);
    const unadopted: { entry: BridgeWorkerRegistryEntry; reason: string }[] =
      normalizedLive
        .filter((entry) => !adoptable.includes(entry))
        .map((entry) => ({
          entry,
          reason:
            entry.formatVersion !== BRIDGE_WORKER_REGISTRY_FORMAT_VERSION
              ? "incompatible-registry-format"
              : entry.capabilities === null
                ? "handshake-not-recorded"
                : hasCompatibleBridgeVersions(entry)
                  ? "no-threads"
                  : "incompatible-protocol-or-framing",
        }));
    const newestByProcess = new Map<string, BridgeWorkerRegistryEntry>();
    for (const entry of adoptable) {
      const key = bridgeWorkerProcessSlot(entry);
      const current = newestByProcess.get(key);
      if (current === undefined || entry.startedAt > current.startedAt) {
        newestByProcess.set(key, entry);
      }
    }
    for (const entry of adoptable) {
      if (newestByProcess.get(bridgeWorkerProcessSlot(entry)) !== entry) {
        unadopted.push({ entry, reason: "superseded-by-newer-worker" });
      }
    }
    const adopted: BridgeWorkerRegistryEntry[] = [];
    const byEnvironment = new Map<string, BridgeWorkerRegistryEntry[]>();
    for (const entry of newestByProcess.values()) {
      const group = byEnvironment.get(entry.environmentId) ?? [];
      group.push(entry);
      byEnvironment.set(entry.environmentId, group);
    }
    for (const [environmentId, entries] of byEnvironment) {
      const workspace = entries[0]?.workspace;
      if (workspace === undefined) continue;
      try {
        const runtimeEntry = await this.ensureEnvironment({
          environmentId,
          workspacePath: workspace.workspacePath,
        });
        const threads = runtimeEntry.runtime.adoptBridgeWorkers({
          dir,
          entries,
        });
        const adoptedThreadIds = new Set(
          threads.map((thread) => thread.threadId),
        );
        for (const entry of entries) {
          if (
            Object.keys(entry.threads).some((threadId) =>
              adoptedThreadIds.has(threadId),
            )
          ) {
            adopted.push(entry);
          } else {
            unadopted.push({ entry, reason: "thread-configs-unreadable" });
          }
        }
        this.adoptedBridgeThreads.push(
          ...threads.map((thread) => ({
            ...thread,
            runtime: runtimeEntry.runtime,
          })),
        );
        for (const thread of threads) {
          this.adoptingThreadIds.add(thread.threadId);
        }
        if (threads.length > 0) {
          this.adoptionSettled = pendingAdoptionGate();
          runtimeEntry.adoptionProtectedUntil =
            Date.now() + ADOPTED_RUNTIME_PROTECTION_MS;
          this.options.logger?.info(
            { environmentId, protectedForMs: ADOPTED_RUNTIME_PROTECTION_MS },
            "Adopted environment runtime is protected from eviction while its provider work is unknown",
          );
        }
      } catch (error) {
        this.options.logger?.warn(
          { environmentId, err: error },
          "Could not adopt provider bridge workers; retiring them",
        );
        unadopted.push(
          ...entries.map((entry) => ({ entry, reason: "adoption-failed" })),
        );
      }
    }
    const retirements: {
      id: string;
      pid: number | null;
      reason: string;
      socketPath: string;
    }[] = [
      ...unadopted.map(({ entry, reason }) => ({
        id: entry.id,
        pid: entry.pid,
        reason,
        socketPath: entry.socketPath,
      })),
      ...retirable.map((item) => ({
        id: item.id,
        pid: null,
        reason: "unparseable-entry",
        socketPath: item.socketPath,
      })),
    ];
    if (retirements.length > 0) {
      await this.deferWhileProviderSignInRenews("bridge-worker-retired");
    }
    const retired = await Promise.all(
      retirements.map(async ({ id, pid, reason, socketPath }) => ({
        id,
        pid,
        reason,
        outcome: await retireBridgeWorker({
          dir,
          id,
          socketPath,
          timeoutMs: BRIDGE_WORKER_RETIRE_TIMEOUT_MS,
        }),
      })),
    );
    if (adopted.length > 0 || reaped.length > 0 || retired.length > 0) {
      this.options.logger?.info(
        {
          adopted: adopted.map((entry) => ({ id: entry.id, pid: entry.pid })),
          reaped: reaped.map((entry) => ({
            id: entry.id,
            pid: entry.pid,
            reason: "process-not-running",
          })),
          retired,
        },
        "Reconciled provider bridge workers left by a previous host daemon",
      );
    }
  }

  listAdoptedBridgeThreads(): {
    threadId: string;
    activeTurnId: string | null;
  }[] {
    return this.adoptedBridgeThreads.map(({ threadId, activeTurnId }) => ({
      threadId,
      activeTurnId,
    }));
  }

  async completeBridgeWorkerAdoption(
    fetchActiveTurnIds: (
      threadIds: readonly string[],
    ) => Promise<ReadonlyMap<string, string | null>>,
  ): Promise<void> {
    const adopted = this.adoptedBridgeThreads.splice(0);
    if (adopted.length === 0) return;
    try {
      await this.continueAdoptedThreads(adopted, fetchActiveTurnIds);
    } finally {
      this.adoptingThreadIds.clear();
      this.adoptionSettled.resolve();
    }
  }

  async whenBridgeWorkerAdoptionSettled(threadId?: string): Promise<void> {
    if (this.adoptionSettled.settled) return;
    if (threadId !== undefined && !this.adoptingThreadIds.has(threadId)) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.adoptionSettled.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, BRIDGE_WORKER_ADOPTION_WAIT_MS);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }

  private async continueAdoptedThreads(
    adopted: typeof this.adoptedBridgeThreads,
    fetchActiveTurnIds: (
      threadIds: readonly string[],
    ) => Promise<ReadonlyMap<string, string | null>>,
  ): Promise<void> {
    let activeTurnIds: ReadonlyMap<string, string | null>;
    try {
      activeTurnIds = await fetchActiveTurnIds(
        adopted.map((thread) => thread.threadId),
      );
    } catch (error) {
      this.options.logger?.warn(
        { err: error },
        "Could not confirm adopted turns with the server; continuing them as new segments",
      );
      activeTurnIds = new Map();
    }
    for (const runtime of new Set(adopted.map((thread) => thread.runtime))) {
      runtime.completeBridgeWorkerAdoption(activeTurnIds);
    }
  }

  async shutdownAll(mode: RuntimeShutdownMode = "stop"): Promise<void> {
    this.runtimesClosed = true;
    for (const pending of this.pendingEnvironmentProvisions.values()) {
      pending.abortController.abort(
        new WorkspaceError(
          "provision_cancelled",
          "Environment provisioning was cancelled because the host daemon is shutting down",
        ),
      );
    }
    const entries = [...this.entries.values()];
    for (const pending of this.pendingEntries.values()) {
      try {
        entries.push(await pending);
      } catch {}
    }
    this.entries.clear();
    this.pendingEntries.clear();

    if (mode === "detach" && entries.length > 0) {
      this.options.logger?.info(
        { environmentIds: entries.map((entry) => entry.environmentId) },
        "Detaching from environment runtimes; their provider bridge workers keep running",
      );
    }
    if (mode === "detach") {
      await Promise.all(entries.map((entry) => entry.runtime.detach()));
    } else {
      for (const entry of entries) {
        await this.stopRuntimeEntry(entry, "host-daemon-stopped");
      }
    }
    await this.shutdownAllProviderMaintenanceRuntimes();
    await this.stopWatchingDataDirSkillsRoot();
    this.stopWatchingDataDirSkillsRoot = STOP_WATCHING;
    await this.cleanupUnusedInjectedSkillStagingDirs([]);
  }

  private buildUnexpectedProviderExitEvents(
    info: AgentRuntimeProcessExitInfo,
  ): ThreadEvent[] {
    const message = buildProviderProcessExitMessage(info);
    const detail = buildProviderProcessExitDetail(info);
    const events: ThreadEvent[] = [];

    for (const thread of info.threads) {
      if (thread.pendingTurnStartRetryable) {
        continue;
      }
      if (thread.activeTurnId === null) {
        if (thread.pendingTurnStart) {
          events.push({
            type: "system/error",
            threadId: thread.threadId,
            scope: threadScope(),
            code: "provider_process_exited",
            message,
            ...(detail ? { detail } : {}),
          });
        }
        continue;
      }

      if (thread.providerThreadId === null) {
        continue;
      }

      events.push({
        type: "turn/completed",
        threadId: thread.threadId,
        providerThreadId: thread.providerThreadId,
        scope: turnScope(thread.activeTurnId),
        status: "failed",
        error: { message },
      });
      events.push({
        type: "system/error",
        threadId: thread.threadId,
        scope: turnScope(thread.activeTurnId),
        code: "provider_process_exited",
        message,
        ...(detail ? { detail } : {}),
      });
    }

    return events;
  }

  private async createProviderMaintenanceRuntime(
    args: { dataDir: string },
    slot: ProviderMaintenanceRuntimeSlot,
  ): Promise<AgentRuntime> {
    const workspacePath = path.join(
      args.dataDir,
      PROVIDER_MAINTENANCE_WORKSPACE_DIR,
    );
    await mkdir(workspacePath, { recursive: true });

    let runtime: AgentRuntime | null = null;
    const shellEnv = this.getShellEnv();
    const providerProcessEnv = providerProcessEnvFromShellEnv(shellEnv);
    runtime = this.createRuntime({
      workspacePath,
      ...(providerProcessEnv ? { env: providerProcessEnv } : {}),
      shellEnv,
      threadStorageRootPath: this.options.threadStorageRootPath ?? undefined,
      bridgeBundleDir: this.options.bridgeBundleDir,
      onEvent: (event) => {
        this.options.onStderr?.(
          `Dropping provider maintenance event ${event.type}; no environment owns provider-only maintenance commands.`,
          event.threadId,
        );
      },
      onToolCall:
        this.options.onToolCall ??
        (async () => ({
          contentItems: [],
          success: true,
        })),
      onInteractiveRequest: this.options.onInteractiveRequest,
      onStderr: this.options.onStderr,
      onProcessExit: (info) => {
        if (
          runtime &&
          this.providerMaintenanceSlots.get(slot.key) === slot &&
          runtime.listRunningProviders().length === 0
        ) {
          this.clearProviderMaintenanceSlotIdleTimer(slot);
          this.providerMaintenanceSlots.delete(slot.key);
        }
        this.options.onProcessExit?.(info);
      },
    });
    return runtime;
  }

  private async createEntry(args: CreateEntryArgs): Promise<RuntimeEntry> {
    const provision =
      args.provision ??
      (args.workspacePath ? { path: args.workspacePath } : null);

    if (!provision) {
      throw new Error(
        `Missing folder path for environment ${args.environmentId}`,
      );
    }

    const workspace = await this.provisionHostWorkspace({
      ...provision,
      signal: args.provisionSignal,
    });
    const workspaceWriteRoots =
      await workspace.getAdditionalWorkspaceWriteRoots();
    let runtime: AgentRuntime | null = null;
    const shellEnv = this.getShellEnv();
    const shellEnvGeneration = this.shellEnvGeneration;
    const providerProcessEnv = providerProcessEnvFromShellEnv(shellEnv);
    runtime = this.createRuntime({
      workspacePath: workspace.path,
      ...(args.skillConfig ? { skillRoots: args.skillConfig.skillRoots } : {}),
      ...(providerProcessEnv ? { env: providerProcessEnv } : {}),
      shellEnv,
      threadStorageRootPath: this.options.threadStorageRootPath ?? undefined,
      bridgeBundleDir: this.options.bridgeBundleDir,
      ...(this.options.dataDir === undefined
        ? {}
        : {
            bridgeWorkers: {
              dir: bridgeWorkerDirForDataDir(this.options.dataDir),
              environmentId: args.environmentId,
              workspace: {
                workspacePath: workspace.path,
                workspaceProvisionType: "unmanaged",
                personalWorkspaceRoot: null,
              },
            },
          }),
      onEvent: (event, delivery) => {
        this.options.onEvent?.({
          environmentId: args.environmentId,
          event,
          ...(delivery === undefined ? {} : { delivery }),
        });
      },
      onToolCall:
        this.options.onToolCall ??
        (async () => ({
          contentItems: [],
          success: true,
        })),
      onInteractiveRequest: this.options.onInteractiveRequest,
      onStderr: this.options.onStderr,
      onProviderRecovery: (hint) => {
        this.options.logger?.debug(
          {
            environmentId: args.environmentId,
            providerId: hint.providerId,
            threadId: hint.threadId,
            kind: hint.kind,
            retryable: hint.retryable,
            message: hint.message,
          },
          "Provider bridge raised a recovery hint",
        );
      },
      onProcessExit: (info) => {
        if (!info.expected) {
          for (const event of this.buildUnexpectedProviderExitEvents(info)) {
            this.options.onEvent?.({
              environmentId: args.environmentId,
              event,
            });
          }
        }
        const current = this.entries.get(args.environmentId);
        if (
          !info.expected &&
          current?.runtime === runtime &&
          runtime.listRunningProviders().length === 0
        ) {
          this.entries.delete(args.environmentId);
        }
        this.options.onProcessExit?.(info);
      },
    });

    return {
      adoptionProtectedUntil: null,
      environmentId: args.environmentId,
      runtime,
      shellEnvGeneration,
      skillCatalogHash: args.skillConfig?.catalogHash ?? null,
      skillRoots: args.skillConfig?.skillRoots ?? [],
      retainedSkillCatalogHashes: new Set(
        args.skillConfig ? [args.skillConfig.catalogHash] : [],
      ),
      terminals: new Set<string>(),
      workspace,
      workspaceWriteRoots,
      path: workspace.path,
    };
  }

  private provisionHostWorkspace(
    provision: ProvisionWorkspaceArgs,
  ): Promise<HostWorkspace> {
    return this.provisionWorkspace({
      ...provision,
      ...userExecutableProcessOptions(this.getShellEnv()),
    });
  }

  private ensureDataDirSkillsWatcher(): void {
    if (
      !this.hostWatcher?.watchDataDirSkillsRoot ||
      this.stopWatchingDataDirSkillsRoot !== STOP_WATCHING
    ) {
      return;
    }

    const dataDirSkillsRootPath = this.options.dataDirSkillsRootPath;
    if (!dataDirSkillsRootPath) {
      return;
    }

    this.stopWatchingDataDirSkillsRoot =
      this.hostWatcher.watchDataDirSkillsRoot({
        dataDirSkillsRootPath,
        onChange: (event) => {
          this.options.onInjectedSkillsChanged?.({
            changedPaths: event.changedPaths,
            sourceType: event.sourceType,
          });
        },
        onWatchError: (error) => {
          this.options.onDataDirSkillsWatchError?.({
            error,
          });
        },
      });
  }
}

export type RuntimeShutdownMode = "detach" | "stop";

const BRIDGE_WORKER_RETIRE_TIMEOUT_MS = 2_000;

function bridgeWorkerProcessSlot(entry: BridgeWorkerRegistryEntry): string {
  return `${entry.environmentId}\n${entry.processKey}`;
}

const legacyThreadConfigSchema = z.object({
  bridgeLaunch: z.object({
    capabilities: z
      .object({
        fork: z.enum(["none", "tip", "checkpoint"]),
        supportsThreadArchive: z.boolean(),
        supportsThreadRename: z.boolean(),
      })
      .passthrough(),
  }),
  sessionRestorable: z.boolean(),
});

const legacyProviderHandshakeDefaults: Record<
  string,
  Pick<
    BridgeCapabilities,
    "threadGoalClear" | "approvalEnforcedBy" | "steerMode"
  >
> = {
  "claude-code": {
    threadGoalClear: false,
    approvalEnforcedBy: "provider",
    steerMode: "inject",
  },
  codex: {
    threadGoalClear: true,
    approvalEnforcedBy: "runtime",
    steerMode: "inject",
  },
  pi: {
    threadGoalClear: false,
    approvalEnforcedBy: "runtime",
    steerMode: "inject",
  },
};

function inferLegacyBridgeCapabilities(
  entry: BridgeWorkerRegistryEntry,
): BridgeCapabilities | null {
  if (entry.formatVersion !== 1 || entry.capabilities !== null) return null;
  const declaration = legacyProviderHandshakeDefaults[entry.providerId];
  if (declaration === undefined) return null;
  const firstThread = Object.values(entry.threads)[0];
  if (firstThread === undefined) return null;
  const parsed = legacyThreadConfigSchema.safeParse(firstThread.config);
  if (!parsed.success) return null;
  return bridgeCapabilitiesSchema.parse({
    sessionRestore: parsed.data.sessionRestorable,
    threadArchive: parsed.data.bridgeLaunch.capabilities.supportsThreadArchive,
    threadRename: parsed.data.bridgeLaunch.capabilities.supportsThreadRename,
    ...declaration,
    fork: parsed.data.bridgeLaunch.capabilities.fork,
    grammarVersions: ASSEMBLER_GRAMMAR_VERSIONS,
    skills: { configure: true },
  });
}

function migrateLegacyBridgeWorkerEntry(
  dir: string,
  entry: BridgeWorkerRegistryEntry,
): BridgeWorkerRegistryEntry {
  const capabilities = inferLegacyBridgeCapabilities(entry);
  if (capabilities === null) return entry;
  const migrated = {
    ...entry,
    formatVersion: BRIDGE_WORKER_REGISTRY_FORMAT_VERSION,
    capabilities,
    capabilitiesSource: "inferred" as const,
  };
  writeBridgeWorkerEntry(dir, migrated);
  return migrated;
}

function hasCompatibleBridgeVersions(
  entry: BridgeWorkerRegistryEntry,
): boolean {
  return (
    entry.bridgeProtocolVersion === PROVIDER_BRIDGE_PROTOCOL_VERSION &&
    entry.transportVersion >= BRIDGE_SOCKET_MIN_ADOPTABLE_TRANSPORT_VERSION &&
    entry.transportVersion <= BRIDGE_SOCKET_TRANSPORT_VERSION
  );
}

function isAdoptableBridgeWorker(entry: BridgeWorkerRegistryEntry): boolean {
  return (
    entry.formatVersion === BRIDGE_WORKER_REGISTRY_FORMAT_VERSION &&
    hasCompatibleBridgeVersions(entry) &&
    entry.capabilities !== null &&
    Object.keys(entry.threads).length > 0
  );
}

const BRIDGE_WORKER_ADOPTION_WAIT_MS = 15_000;
const ADOPTED_RUNTIME_PROTECTION_MS = 15 * 60_000;

interface AdoptionGate {
  promise: Promise<void>;
  resolve: () => void;
  settled: boolean;
}

function settledAdoptionGate(): AdoptionGate {
  return {
    promise: Promise.resolve(),
    resolve: () => undefined,
    settled: true,
  };
}

function pendingAdoptionGate(): AdoptionGate {
  let settle: () => void = () => undefined;
  const gate: AdoptionGate = {
    promise: new Promise<void>((resolve) => {
      settle = resolve;
    }),
    resolve: () => {
      gate.settled = true;
      settle();
    },
    settled: false,
  };
  return gate;
}

function bridgeWorkerDirForDataDir(dataDir: string): string {
  return path.join(dataDir, "bridge-workers");
}
