import {
  createBranchAtPinnedTip,
  deleteCreatedBranch,
  describeContinuity,
  pinPreviousAttempt,
  type PinnedPreviousAttempt,
  type PreviousAttemptRequest,
} from "./previous-attempt.js";
import {
  findWorktreeEntry,
  parseWorktreeListPorcelain,
  selectAdoptableWorktrees,
  type GitWorktreeEntry,
} from "./worktree-list.js";
import fs from "node:fs/promises";
import {
  directoryTreeChangedSince,
  coarseFileTimestamp,
  inspectTreeBeforeMove,
  inspectTreeBeforeMoveInChild,
  FILE_TIMESTAMP_LAG_MS,
  recordOwnWrite,
  removeDirectoryTree,
  removeDirectoryTreeInChild,
  RetainedRecoveryError,
  keptTreeReasons,
  removalChildExited,
  stuckRemovalProcess,
  stuckRemovalReason,
  untrustedTimestampFilesystem,
  type ChildInspectionOptions,
  type ChildInspectionOutcome,
  type ChildRemovalControls,
  type ChildRemovalOptions,
  type RemoveDirectoryTreeHooks,
  type RemoveDirectoryTreeResult,
  type RemovalHeartbeat,
  type RemoveTreeFileHandle,
  type TimestampFilesystemProbe,
} from "bb-environment-provider-host/remove-directory-tree";
import { removalDeadlineReason } from "bb-environment-provider-host/remove-timeout";
import { worktreeTrashEntryName } from "bb-environment-provider-host/worktree-trash";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  beginCopy,
  fingerprintSource,
  inspectCreatedBy,
  describeRetainedCopies,
  recordCopy,
  retainCreatedCopies,
  type CreatedBy,
  type RetainedCopies,
  type SourceFingerprint,
} from "./created-by.js";
import {
  WORKTREE_PRESERVED_CODE,
  acquireRemoteEvidence,
  findPreservationReasons,
  identifyWorktree,
  isWorktreePreservedError,
  worktreePreservedError,
  type RemoteEvidence,
  type WorktreeIdentity,
} from "./worktree-preservation.js";
import { markCreateFailure } from "./create-failure.js";
import type { RepositoryScanHooks } from "./repository-detection.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  findWorktreeForBranch,
  getCurrentBranch,
  getGitCommonDir,
  hasRef,
  readDefaultBranch,
  readGitRepositoryState,
  resolveBranchRef,
  runGit,
  WorkspaceError,
  type GitProcessOptions,
  type RunGitOptions,
} from "bb-environment-provider-host/git";
import {
  ProcessLocalQueuedLockTimeoutError,
  runGitWithWorktreeMetadataLock,
  tryWithCheckoutMutationLock,
  withGitRefMutationLock,
  withWorktreeMetadataLock,
} from "bb-environment-provider-host/locks";
import { resolveRetainedRoot, resolveTrashRoot } from "./paths.js";
import {
  createProvisionCancelledError,
  emitCwd,
  emitGitOutput,
  emitOutput,
  emitStep,
  isProvisionAbortError,
  throwIfProvisionAborted,
  type ProgressCallback,
} from "bb-environment-provider-host/transcript";
import {
  copyWorktreeIncludeFiles,
  WORKTREE_INCLUDE_FILE_NAME,
  type CopyWorktreeIncludeFilesResult,
} from "./worktree-include.js";
import type { ResolvedWorktreeBaseBranch } from "./base-branch.js";

export type BranchMode = "reset" | "reuse-existing";

export interface CreateWorktreeArgs {
  sourcePath: string;
  targetPath: string;
  completionPath: string;
  ownWorktreesRoot: string;
  retainedRoot?: string | undefined;
  trashRoot?: string | undefined;
  branchName: string | null;
  previousAttempt?: PreviousAttemptRequest | undefined;
  baseBranch: ResolvedWorktreeBaseBranch | null;
  branchMode: BranchMode;
  role?: "workspace" | "folder" | undefined;
  onProgress?: ProgressCallback | undefined;
  signal?: AbortSignal | undefined;
}

export interface RemovalDeadline {
  signal: AbortSignal;
  ms: number;
}

interface RemovalChild {
  pid: number;
  exited: Promise<void>;
}

interface TreeWalkBounds {
  signal: AbortSignal | undefined;
  deadline: RemovalDeadline | undefined;
  target: string;
  stage: { current: string };
  unexitedChildren: RemovalChild[];
  childControls: Pick<
    ChildRemovalControls,
    "graceMs" | "exitWaitMs" | "killSignal"
  >;
}

async function liveRemovalChild(
  bounds: TreeWalkBounds,
): Promise<RemovalChild | null> {
  for (const child of bounds.unexitedChildren)
    if (!(await removalChildExited(child.exited, bounds.deadline?.signal)))
      return child;
  return null;
}

const DETACHED_COMPLETION = "HEAD";

interface RemoveWorktreeArgs {
  path: string;
  rootPath: string;
  completionPath?: string | undefined;
  createdBy?: CreatedBy | undefined;
  branchName?: string | undefined;
  retainedRoot?: string | undefined;
  trashRoot: string;
  retention?: RetentionState | undefined;
  onProgress?: ProgressCallback | undefined;
  signal?: AbortSignal | undefined;
  deadline?: RemovalDeadline | undefined;
  fetchTimeoutMs?: number | undefined;
  testHooks?:
    | {
        now?: () => number;
        platform?: NodeJS.Platform;
        timestampFilesystem?: TimestampFilesystemProbe;
        renamedCtimeNs?: (renamed: string, actual: bigint) => bigint;
        entryDevice?: (entry: string, device: number) => number;
        repositoryScan?: RepositoryScanHooks;
        afterFinalBaseline?: (
          worktreePath: string,
          gitDir: string,
        ) => Promise<void>;
        afterFinalInspection?: (
          worktreePath: string,
          gitDir: string,
        ) => Promise<void>;
        afterFinalCheck?: (
          worktreePath: string,
          gitDir: string,
        ) => Promise<void>;
        trashRename?: (from: string, to: string) => Promise<void>;
        afterDirectoryListed?: (
          directory: string,
          entries: readonly string[],
        ) => Promise<void>;
        beforeEntryRemoval?: (entry: string) => Promise<void>;
        beforeEntryRename?: (entry: string) => Promise<void>;
        afterEntryCheck?: (entry: string) => Promise<void>;
        afterEntryQuarantined?: (
          entry: string,
          quarantined: string,
        ) => Promise<void>;
        beforeQuarantinePinLink?: (
          source: string,
          pin: string,
        ) => Promise<void>;
        recoveryLink?: (pin: string, destination: string) => Promise<void>;
        recoveryWrite?: (
          destination: RemoveTreeFileHandle,
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => Promise<{ bytesWritten: number }>;
        beforePinCleanup?: (pin: string, restoredPath: string) => Promise<void>;
        createPinSuffix?: () => string;
        onRemovalHeartbeat?: (heartbeat: RemovalHeartbeat) => void;
        removalChild?: Pick<
          ChildRemovalControls,
          "graceMs" | "exitWaitMs" | "killSignal"
        >;
      }
    | undefined;
}

interface RetentionState {
  retained: RetainedCopies | null;
}

function appendToError(error: unknown, text: string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const combined = `${message}. ${text}`;
  if (!(error instanceof Error)) return new Error(combined, { cause: error });
  try {
    Object.defineProperty(error, "message", {
      value: combined,
      configurable: true,
      writable: true,
    });
    return error;
  } catch {
    return new Error(combined, { cause: error });
  }
}

function annotateRetained(
  error: unknown,
  retained: RetainedCopies | null,
): unknown {
  if (retained === null) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(retained.directory)) return error;
  return appendToError(error, describeRetainedCopies(retained));
}

export interface RemoveWorktreeResult {
  retained: RetainedCopies | null;
}

const REMOTE_BASE_FETCH_TIMEOUT_MS = 60_000;
const REMOTE_REF_LOCK_RETRY_INTERVAL_MS = 200;
const REMOTE_REF_LOCK_RETRY_TIMEOUT_MS = 2_000;
const WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT = 20;

type ConcurrentRemoteRefUpdateErrorKind = "stale-value" | "lock-file-exists";

function signalOptions(
  signal: AbortSignal | undefined,
): GitProcessOptions & { signal?: AbortSignal } {
  return signal !== undefined ? { signal } : {};
}

function classifyConcurrentRemoteRefUpdateError(
  error: unknown,
  remoteRef: string,
): ConcurrentRemoteRefUpdateErrorKind | null {
  if (
    !(error instanceof WorkspaceError) ||
    error.code !== "git_command_failed"
  ) {
    return null;
  }

  if (
    error.message.endsWith(
      `error: fetching ref ${remoteRef} failed: reference already exists`,
    )
  ) {
    return "lock-file-exists";
  }

  const lockFailurePrefix = `cannot lock ref '${remoteRef}': `;
  const lockFailureDetail = error.message.split(lockFailurePrefix)[1];
  if (lockFailureDetail === undefined) {
    return null;
  }

  if (
    /^is at [0-9a-f]+ but expected [0-9a-f]+(?:\n|$)/u.test(lockFailureDetail)
  ) {
    return "stale-value";
  }
  if (
    /^Unable to create '.+\.lock': File exists\.(?:\n|$)/u.test(
      lockFailureDetail,
    )
  ) {
    return "lock-file-exists";
  }
  return null;
}

export function isFetchFailureWithFallback(error: unknown): boolean {
  return (
    error instanceof WorkspaceError &&
    (error.code === "git_command_failed" ||
      error.code === "git_command_timeout")
  );
}

async function readShortCommit(
  sourcePath: string,
  ref: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const result = await runGit(
    ["rev-parse", "--verify", "--quiet", "--short", `${ref}^{commit}`],
    { cwd: sourcePath, ...signalOptions(signal), allowFailure: true },
  );
  const commit = result.stdout.trim();
  return result.exitCode === 0 && commit !== "" ? commit : null;
}

async function ensureExistingWorkspaceMatches(
  targetPath: string,
  branchName: string | null,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await fs.access(targetPath);
  } catch {
    return false;
  }

  try {
    const currentBranch = await getCurrentBranch(targetPath);
    throwIfProvisionAborted(signal);
    return branchName === null || currentBranch === branchName;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

async function realpathOrResolved(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

async function isPathInside(root: string, target: string): Promise<boolean> {
  const relative = path.relative(
    await realpathOrResolved(root),
    await realpathOrResolved(target),
  );
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

async function refuseAbandonedAttemptWorktree(args: {
  sourcePath: string;
  ownWorktreesRoot: string;
  branchName: string;
}): Promise<void> {
  const holder = await findWorktreeForBranch(args.sourcePath, args.branchName);
  if (holder === null || !(await isPathInside(args.ownWorktreesRoot, holder))) {
    return;
  }
  throw new WorkspaceError(
    "abandoned_worktree_preserved",
    `Branch ${args.branchName} is still checked out at ${holder} by an earlier workspace, so it was left alone. bb removes a workspace only through its owner's cleanup; finish or remove ${holder} yourself, then retry.`,
  );
}

async function ensureWorkspaceParentDirectory(
  targetPath: string,
): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
}

async function waitForProvisionRetry(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await delay(
      delayMs,
      undefined,
      signal !== undefined ? { signal } : undefined,
    );
  } catch (error) {
    if (signal?.aborted) {
      throw createProvisionCancelledError(error);
    }
    throw error;
  }
}

export async function resolveRemoteBaseBranch(
  sourcePath: string,
  baseBranch: string,
  signal: AbortSignal | undefined,
): Promise<{ remote: string; branch: string } | null> {
  if (!baseBranch.includes("/")) {
    return null;
  }

  const remotes = (
    await runGit(["remote"], {
      cwd: sourcePath,
      ...(signal !== undefined ? { signal } : {}),
    })
  ).stdout
    .split("\n")
    .map((remote) => remote.trim())
    .filter(Boolean);
  const matchingRemotes = remotes
    .filter(
      (remote) =>
        baseBranch.startsWith(`${remote}/`) &&
        baseBranch.length > remote.length + 1,
    )
    .sort((left, right) => right.length - left.length);
  const remote = matchingRemotes[0];
  if (!remote) {
    return null;
  }

  return {
    remote,
    branch: baseBranch.slice(remote.length + 1),
  };
}

export async function fetchRemoteBaseBranch(args: {
  sourcePath: string;
  baseBranch: string;
  fetchFailureFallback: boolean;
  onProgress: ProgressCallback | undefined;
  signal: AbortSignal | undefined;
}): Promise<void> {
  const remoteBase = await resolveRemoteBaseBranch(
    args.sourcePath,
    args.baseBranch,
    args.signal,
  );
  if (!remoteBase) {
    return;
  }

  const startedAt = Date.now();
  emitStep({
    onProgress: args.onProgress,
    key: "git-fetch-started",
    text: `Fetching ${args.baseBranch}`,
    status: "started",
    startedAt,
  });

  const remoteRef = `refs/remotes/${remoteBase.remote}/${remoteBase.branch}`;
  const refspec = `+refs/heads/${remoteBase.branch}:${remoteRef}`;
  const gitProcessOptions = signalOptions(args.signal);
  try {
    throwIfProvisionAborted(args.signal);
    const commonDir = await getGitCommonDir(args.sourcePath, gitProcessOptions);
    const fetchBaseBranch = async (): Promise<void> => {
      try {
        await withGitRefMutationLock(
          commonDir,
          () =>
            runGit(["fetch", "--quiet", remoteBase.remote, refspec], {
              cwd: args.sourcePath,
              ...gitProcessOptions,
              env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
              timeoutMs: REMOTE_BASE_FETCH_TIMEOUT_MS,
            }),
          args.signal !== undefined ? { signal: args.signal } : {},
        );
      } catch (error) {
        if (args.signal?.aborted && !isProvisionAbortError(error)) {
          throw createProvisionCancelledError(error);
        }
        if (error instanceof ProcessLocalQueuedLockTimeoutError) {
          throw new WorkspaceError(
            "git_command_timeout",
            `Timed out waiting to fetch ${args.baseBranch} because another Git ref update is still running`,
            { cause: error },
          );
        }
        throw error;
      }
    };
    let staleValueRetried = false;
    let lockFileRetryDeadline: number | undefined;
    while (true) {
      try {
        await fetchBaseBranch();
        break;
      } catch (error) {
        const errorKind = classifyConcurrentRemoteRefUpdateError(
          error,
          remoteRef,
        );
        if (errorKind === null) {
          throw error;
        }
        if (errorKind === "stale-value") {
          if (staleValueRetried) {
            throw error;
          }
          staleValueRetried = true;
          throwIfProvisionAborted(args.signal);
          continue;
        }

        lockFileRetryDeadline ??= Date.now() + REMOTE_REF_LOCK_RETRY_TIMEOUT_MS;
        const remainingRetryMs = lockFileRetryDeadline - Date.now();
        if (remainingRetryMs <= 0) {
          throw error;
        }
        throwIfProvisionAborted(args.signal);
        await waitForProvisionRetry(
          Math.min(REMOTE_REF_LOCK_RETRY_INTERVAL_MS, remainingRetryMs),
          args.signal,
        );
      }
    }
    emitStep({
      onProgress: args.onProgress,
      key: "git-fetch-completed",
      text: `Fetched ${args.baseBranch}`,
      status: "completed",
      startedAt,
      metadata: { durationMs: Date.now() - startedAt },
    });
  } catch (error) {
    emitStep({
      onProgress: args.onProgress,
      key: "git-fetch-failed",
      text: `Failed to fetch ${args.baseBranch}`,
      status: "failed",
      startedAt,
      metadata: { durationMs: Date.now() - startedAt },
    });
    if (
      !args.fetchFailureFallback ||
      args.signal?.aborted ||
      !isFetchFailureWithFallback(error)
    ) {
      throw error;
    }
    const fallbackCommit = await readShortCommit(
      args.sourcePath,
      remoteRef,
      args.signal,
    );
    if (fallbackCommit === null) throw error;
    emitOutput(
      args.onProgress,
      "git-fetch",
      error instanceof Error ? error.message : String(error),
    );
    emitStep({
      onProgress: args.onProgress,
      key: "git-fetch-fallback",
      text: `Using the last fetched ${args.baseBranch} (${fallbackCommit}); it may be out of date`,
      status: "completed",
    });
  }
}

function summarizePaths(paths: readonly string[]): string {
  const shown = paths.slice(0, WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT);
  const hiddenCount = paths.length - shown.length;
  const suffix = hiddenCount > 0 ? `, and ${hiddenCount} more` : "";
  return `${shown.join(", ")}${suffix}`;
}

async function copyIncludedFiles(args: {
  sourcePath: string;
  targetPath: string;
  createdBy: CreatedBy | undefined;
  onProgress: ProgressCallback | undefined;
  signal: AbortSignal | undefined;
}): Promise<void> {
  throwIfProvisionAborted(args.signal);
  const startedAt = Date.now();
  let result: CopyWorktreeIncludeFilesResult;
  try {
    result = await copyWorktreeIncludeFiles({
      sourcePath: args.sourcePath,
      targetPath: args.targetPath,
      signal: args.signal,
      ...(args.createdBy !== undefined
        ? {
            ledger: {
              expect: fingerprintSource,
              begin: (relativePath: string) =>
                beginCopy(args.createdBy!, relativePath),
              record: (
                relativePath: string,
                file: string,
                expected: SourceFingerprint | null,
              ) => recordCopy(args.createdBy!, relativePath, file, expected),
            },
          }
        : {}),
    });
  } catch (error) {
    if (isProvisionAbortError(error)) {
      throw error;
    }
    emitOutput(
      args.onProgress,
      "worktree-include",
      `Skipped ${WORKTREE_INCLUDE_FILE_NAME}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return;
  }
  if (!result.ran) {
    return;
  }

  for (const skipped of result.skipped.slice(
    0,
    WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT,
  )) {
    emitOutput(args.onProgress, "worktree-include", `Skipped ${skipped}`);
  }
  const hiddenSkipCount =
    result.skipped.length - WORKTREE_INCLUDE_TRANSCRIPT_PATH_LIMIT;
  if (hiddenSkipCount > 0) {
    emitOutput(
      args.onProgress,
      "worktree-include",
      `Skipped ${hiddenSkipCount} more file(s)`,
    );
  }
  if (result.copied.length > 0) {
    emitOutput(
      args.onProgress,
      "worktree-include",
      `Copied ${result.copied.length} file(s): ${summarizePaths(result.copied)}`,
    );
  }
  emitStep({
    onProgress: args.onProgress,
    key: "worktree-include-completed",
    text: `Copied ${result.copied.length} file(s) from ${WORKTREE_INCLUDE_FILE_NAME}`,
    status: "completed",
    startedAt,
    metadata: { durationMs: Date.now() - startedAt },
  });
}

async function readCompletedBranch(
  completionPath: string,
): Promise<string | null> {
  try {
    return (await fs.readFile(completionPath, "utf8")).trim() || null;
  } catch {
    return null;
  }
}

export async function readNamedWorktreeBranch(
  completionPath: string,
): Promise<string | null> {
  const completed = await readCompletedBranch(completionPath);
  return completed === DETACHED_COMPLETION ? null : completed;
}

async function refreshWorktreeIndex(
  worktreePath: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await runGit(["update-index", "-q", "--refresh", "--force-write-index"], {
      cwd: worktreePath,
      allowFailure: true,
      ...signalOptions(signal),
    });
  } catch (error) {
    if (signal?.aborted) throw createProvisionCancelledError(error);
  }
}

async function finishWorktreeSetup(
  args: CreateWorktreeArgs,
  createdBy?: CreatedBy,
): Promise<void> {
  await refreshWorktreeIndex(args.targetPath, args.signal);
  if (args.role !== "folder") {
    emitCwd({
      onProgress: args.onProgress,
      keySuffix: "target",
      cwd: args.targetPath,
    });
  } else {
    emitStep({
      onProgress: args.onProgress,
      key: "folder-worktree-path",
      text: `Worktree at ${args.targetPath}`,
      status: "completed",
    });
  }
  await copyIncludedFiles({
    sourcePath: args.sourcePath,
    targetPath: args.targetPath,
    createdBy,
    onProgress: args.onProgress,
    signal: args.signal,
  });
  await fs.writeFile(
    args.completionPath,
    `${args.branchName ?? DETACHED_COMPLETION}\n`,
    "utf8",
  );
}

async function readCreatedBy(
  args: CreateWorktreeArgs,
): Promise<CreatedBy | undefined> {
  const head = await runGit(["rev-parse", "HEAD"], {
    cwd: args.targetPath,
    allowFailure: true,
    ...signalOptions(args.signal),
  });
  const sha = head.stdout.trim();
  return head.exitCode === 0 && sha !== ""
    ? { head: sha, copies: new Map() }
    : undefined;
}

async function removeCreateTarget(
  args: CreateWorktreeArgs,
  retention: RetentionState = { retained: null },
  createdBy?: CreatedBy,
): Promise<RemoveWorktreeResult> {
  const dataDir = path.dirname(args.ownWorktreesRoot);
  return await removeWorktree({
    path: args.targetPath,
    rootPath: args.ownWorktreesRoot,
    completionPath: args.completionPath,
    createdBy,
    branchName: args.branchName ?? undefined,
    retainedRoot: args.retainedRoot ?? resolveRetainedRoot(dataDir),
    trashRoot: args.trashRoot ?? resolveTrashRoot(dataDir),
    retention,
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
  });
}

export async function abandonCreateTarget(
  args: CreateWorktreeArgs,
  ownsBranch: boolean,
): Promise<void> {
  await removeCreateTarget(args);
  if (!ownsBranch || args.branchName === null) return;
  try {
    await deleteOwnedBranch({
      repositoryPath: args.sourcePath,
      branchName: args.branchName,
      baseBranch: args.baseBranch?.ref ?? null,
      onProgress: args.onProgress,
      signal: args.signal,
    });
  } catch {
    return;
  }
}

async function refuseExistingCreateTarget(
  args: CreateWorktreeArgs,
): Promise<void> {
  try {
    await fs.lstat(args.targetPath);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      await fs.rm(args.completionPath, { force: true });
      return;
    }
    throw error;
  }
  const targetDescription =
    args.branchName === null
      ? "a completed workspace that this create can reuse"
      : `a workspace on branch ${args.branchName} that this create can reuse`;
  throw new WorkspaceError(
    "target_exists_preserved",
    `${args.targetPath} already exists and is not ${targetDescription}, so it was left alone. bb does not replace an existing workspace; finish or remove it yourself, then retry.`,
  );
}

async function removeCreateTargetAfterFailure(
  args: CreateWorktreeArgs,
  failure: unknown,
  createdBy?: CreatedBy,
): Promise<never> {
  const retention: RetentionState = { retained: null };
  try {
    await removeCreateTarget(args, retention, createdBy);
  } catch (cleanupError) {
    if (
      retention.retained !== null &&
      !isWorktreePreservedError(cleanupError)
    ) {
      throw markCreateFailure(
        appendToError(
          cleanupError,
          `Create failed earlier: ${failure instanceof Error ? failure.message : String(failure)}`,
        ),
        "unknown",
      );
    }
    if (isWorktreePreservedError(cleanupError)) {
      throw new WorkspaceError(
        WORKTREE_PRESERVED_CODE,
        `${failure instanceof Error ? failure.message : String(failure)}. ${cleanupError.message}`,
        { cause: failure },
      );
    }
    throw markCreateFailure(cleanupError, "unknown");
  }
  if (retention.retained !== null) {
    throw new WorkspaceError(
      WORKTREE_PRESERVED_CODE,
      `${failure instanceof Error ? failure.message : String(failure)}. ${describeRetainedCopies(retention.retained)}`,
      { cause: failure },
    );
  }
  throw markCreateFailure(failure, "nothing");
}

export async function createWorktree(
  args: CreateWorktreeArgs,
): Promise<{ path: string; ownsBranch: boolean }> {
  throwIfProvisionAborted(args.signal);
  const branchName = args.branchName;
  if (branchName === null) {
    if (
      (await ensureExistingWorkspaceMatches(
        args.targetPath,
        null,
        args.signal,
      )) &&
      (await readCompletedBranch(args.completionPath)) !== null
    )
      return { path: args.targetPath, ownsBranch: false };
  } else if (
    await ensureExistingWorkspaceMatches(
      args.targetPath,
      branchName,
      args.signal,
    )
  ) {
    const existing = {
      path: args.targetPath,
      ownsBranch:
        args.branchMode === "reset" ||
        (await isKeptOwnedBranch(args.sourcePath, branchName)),
    };
    if ((await readCompletedBranch(args.completionPath)) === branchName) {
      return existing;
    }
    try {
      await finishWorktreeSetup(args);
      return existing;
    } catch (error) {
      await abandonCreateTarget(args, existing.ownsBranch);
      throw error;
    }
  }

  await refuseExistingCreateTarget(args);

  throwIfProvisionAborted(args.signal);
  switch (
    await readGitRepositoryState(args.sourcePath, signalOptions(args.signal))
  ) {
    case "not_git":
      throw new WorkspaceError(
        "not_git_repo",
        `Cannot create a worktree because the source is not a Git repository: ${args.sourcePath}. Initialize it and create at least one commit, then try again.`,
      );
    case "no_commits":
      throw new WorkspaceError(
        "unborn_head",
        `Cannot create a worktree because the repository has no commits: ${args.sourcePath}. Create an initial commit, then try again.`,
      );
    case "has_commits":
      break;
  }

  throwIfProvisionAborted(args.signal);
  if (branchName !== null) {
    await refuseAbandonedAttemptWorktree({
      sourcePath: args.sourcePath,
      ownWorktreesRoot: args.ownWorktreesRoot,
      branchName,
    });
  }

  throwIfProvisionAborted(args.signal);
  const reuseExistingBranch =
    branchName !== null &&
    args.branchMode === "reuse-existing" &&
    (await hasRef(args.sourcePath, `refs/heads/${branchName}`));
  const ownsBranch =
    branchName !== null &&
    (!reuseExistingBranch ||
      (await isKeptOwnedBranch(args.sourcePath, branchName)));
  const remoteTrackingBranch =
    branchName !== null &&
    args.branchMode === "reuse-existing" &&
    !reuseExistingBranch
      ? await findRemoteTrackingBranch(args.sourcePath, branchName, args.signal)
      : null;

  let gitArgs: string[];
  let pinned: PinnedPreviousAttempt | null = null;
  if (!reuseExistingBranch && args.previousAttempt !== undefined) {
    pinned = await pinPreviousAttempt({
      sourcePath: args.sourcePath,
      request: args.previousAttempt,
      signal: args.signal,
    });
  }
  if (reuseExistingBranch && branchName !== null) {
    gitArgs = ["worktree", "add", args.targetPath, branchName];
  } else if (pinned !== null && branchName !== null) {
    throwIfProvisionAborted(args.signal);
    await createBranchAtPinnedTip({
      sourcePath: args.sourcePath,
      pinned,
      newBranch: branchName,
    });
    gitArgs = ["worktree", "add", args.targetPath, branchName];
  } else if (remoteTrackingBranch !== null && branchName !== null) {
    gitArgs = [
      "worktree",
      "add",
      "--track",
      "-b",
      branchName,
      args.targetPath,
      remoteTrackingBranch,
    ];
  } else {
    if (args.previousAttempt !== undefined) {
      emitOutput(
        args.onProgress,
        "worktree-continuity",
        "No earlier attempt of this thread left a branch or a workspace folder, so this attempt starts from the base branch; nothing from an earlier attempt could be lost.",
      );
    }
    if (
      branchName !== null &&
      (await hasRef(args.sourcePath, `refs/heads/${branchName}`))
    ) {
      throw new WorkspaceError(
        "branch_exists_preserved",
        `Branch ${branchName} already exists, so it was not reset to the base branch and its work is kept. Remove or rename that branch yourself, or retry so the create continues on its own attempt branch.`,
      );
    }
    const resolvedBaseBranch = args.baseBranch;
    const baseBranch =
      resolvedBaseBranch?.ref ?? (await readDefaultBranch(args.sourcePath));
    if (!baseBranch) {
      throw new WorkspaceError(
        "missing_default_branch",
        `Cannot resolve default branch for source: ${args.sourcePath}`,
      );
    }
    throwIfProvisionAborted(args.signal);
    await fetchRemoteBaseBranch({
      sourcePath: args.sourcePath,
      baseBranch,
      fetchFailureFallback: resolvedBaseBranch?.fetchFailureFallback ?? false,
      onProgress: args.onProgress,
      signal: args.signal,
    });
    gitArgs =
      branchName === null
        ? ["worktree", "add", "--detach", args.targetPath, baseBranch]
        : [
            "worktree",
            "add",
            "--no-track",
            "-b",
            branchName,
            args.targetPath,
            baseBranch,
          ];
  }

  const worktreeStartedAt = Date.now();
  emitStep({
    onProgress: args.onProgress,
    key: "git-worktree-started",
    text: "Creating worktree",
    status: "started",
    startedAt: worktreeStartedAt,
  });
  let worktreeCreated = false;
  let createdBy: CreatedBy | undefined;
  try {
    throwIfProvisionAborted(args.signal);
    await ensureWorkspaceParentDirectory(args.targetPath);
    const result = await runGitWithWorktreeMetadataLock(gitArgs, {
      cwd: args.sourcePath,
      ...(args.signal !== undefined ? { signal: args.signal } : {}),
    });
    emitGitOutput(args.onProgress, "git-worktree", result);
    emitStep({
      onProgress: args.onProgress,
      key: "git-worktree-completed",
      text: "Created worktree",
      status: "completed",
      startedAt: worktreeStartedAt,
      metadata: { durationMs: Date.now() - worktreeStartedAt },
    });
    worktreeCreated = true;
    if (pinned !== null && branchName !== null) {
      emitOutput(
        args.onProgress,
        "worktree-continuity",
        await describeContinuity({
          sourcePath: args.sourcePath,
          pinned,
          newBranch: branchName,
        }),
      );
    }
    createdBy = await readCreatedBy(args);
    await finishWorktreeSetup(args, createdBy);
    if (ownsBranch && branchName !== null)
      await markKeptOwnedBranch(branchName, {
        cwd: args.sourcePath,
        ...signalOptions(args.signal),
      });
    return { path: args.targetPath, ownsBranch };
  } catch (error) {
    if (!worktreeCreated && pinned !== null && branchName !== null) {
      await deleteCreatedBranch({
        sourcePath: args.sourcePath,
        newBranch: branchName,
        sha: pinned.sha,
      });
    }
    if (!worktreeCreated) {
      emitStep({
        onProgress: args.onProgress,
        key: "git-worktree-failed",
        text: "Worktree setup failed",
        status: "failed",
        startedAt: worktreeStartedAt,
        metadata: { durationMs: Date.now() - worktreeStartedAt },
      });
    }
    return await removeCreateTargetAfterFailure(args, error, createdBy);
  }
}

type TreeWalkHooks = Pick<
  RemoveDirectoryTreeHooks,
  | "afterDirectoryListed"
  | "beforeEntryRemoval"
  | "beforeEntryRename"
  | "afterEntryCheck"
  | "afterEntryQuarantined"
  | "beforeQuarantinePinLink"
  | "recoveryLink"
  | "recoveryWrite"
  | "beforePinCleanup"
  | "createPinSuffix"
  | "entryDevice"
>;

interface TreeRemoval {
  result: RemoveDirectoryTreeResult;
  killed: { pid: number; entry: string } | null;
}

async function removeTree(
  root: string,
  options: ChildRemovalOptions & {
    onHeartbeat?: ((heartbeat: RemovalHeartbeat) => void) | undefined;
  },
  walkHooks: TreeWalkHooks,
  bounds: TreeWalkBounds,
): Promise<TreeRemoval> {
  if (Object.values(walkHooks).some((hook) => hook !== undefined))
    return {
      result: await removeDirectoryTree(root, {
        startedAt: options.startedAt,
        ...(options.rootMetadataBaseline === undefined
          ? {}
          : { rootMetadataBaseline: options.rootMetadataBaseline }),
        ...(options.ownWrites === undefined
          ? {}
          : { ownWrites: options.ownWrites }),
        ...(options.allowQuarantinedRoot === true
          ? { allowQuarantinedRoot: true }
          : {}),
        ...walkHooks,
      }),
      killed: null,
    };
  const controls: ChildRemovalControls = {
    signal: bounds.signal,
    deadline: bounds.deadline?.signal,
    target: bounds.target,
    ...bounds.childControls,
  };
  const removal = await removeDirectoryTreeInChild(root, {
    ...options,
    ...controls,
  });
  if (removal.exit === null)
    bounds.unexitedChildren.push({ pid: removal.pid, exited: removal.exited });
  return {
    result: removal.result,
    killed:
      removal.stop?.killedDuring == null
        ? null
        : { pid: removal.pid, entry: removal.stop.killedDuring },
  };
}

interface TreeInspection {
  outcome: ChildInspectionOutcome;
  killed: { pid: number; entry: string } | null;
}

async function inspectTree(
  root: string,
  options: ChildInspectionOptions & {
    onHeartbeat?: ((heartbeat: RemovalHeartbeat) => void) | undefined;
  },
  walkHooks: Pick<TreeWalkHooks, "afterDirectoryListed" | "entryDevice">,
  bounds: TreeWalkBounds,
): Promise<TreeInspection> {
  if (Object.values(walkHooks).some((hook) => hook !== undefined))
    return {
      outcome: {
        status: "inspected",
        inspection: await inspectTreeBeforeMove(root, options.startedAt, {
          rootMetadata: options.rootMetadata,
          ...walkHooks,
        }),
      },
      killed: null,
    };
  const inspection = await inspectTreeBeforeMoveInChild(root, {
    ...options,
    signal: bounds.signal,
    deadline: bounds.deadline?.signal,
    target: bounds.target,
    ...bounds.childControls,
  });
  if (inspection.exit === null)
    bounds.unexitedChildren.push({
      pid: inspection.pid,
      exited: inspection.exited,
    });
  return {
    outcome: inspection.outcome,
    killed:
      inspection.stop?.killedDuring == null
        ? null
        : { pid: inspection.pid, entry: inspection.stop.killedDuring },
  };
}

function removalStopped(bounds: TreeWalkBounds): boolean {
  return (
    bounds.signal?.aborted === true || bounds.deadline?.signal.aborted === true
  );
}

function stoppedTreeReason(bounds: TreeWalkBounds): string {
  return bounds.deadline?.signal.aborted === true &&
    bounds.signal?.aborted !== true
    ? removalDeadlineReason(bounds.deadline.ms)
    : "the removal was cancelled";
}

function keptTreeRemovalReasons(
  removal: TreeRemoval,
  shown: (entry: string) => string,
  changedDataReason: string,
  bounds: TreeWalkBounds,
): string[] {
  return [
    ...keptTreeReasons(
      removal.result,
      shown,
      changedDataReason,
      stoppedTreeReason(bounds),
    ),
    ...(removal.killed === null
      ? []
      : [
          `the removal process ${removal.killed.pid} was killed during ${shown(removal.killed.entry)}; a partly removed entry may remain at ${path.join(shown(path.dirname(removal.killed.entry)), ".bb-removing-*")}`,
        ]),
  ];
}

export async function nameWorktreeBranch(args: {
  sourcePath: string;
  path: string;
  completionPath: string;
  ownWorktreesRoot: string;
  branchName: string;
  onProgress?: ProgressCallback | undefined;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  if ((await getCurrentBranch(args.path)) === args.branchName) return;
  await refuseAbandonedAttemptWorktree({
    sourcePath: args.sourcePath,
    ownWorktreesRoot: args.ownWorktreesRoot,
    branchName: args.branchName,
  });
  if (await hasRef(args.sourcePath, `refs/heads/${args.branchName}`)) {
    throw new WorkspaceError(
      "branch_exists_preserved",
      `Branch ${args.branchName} already exists, so it was not reset to this worktree and its work is kept. Remove or rename that branch yourself, then retry.`,
    );
  }
  const startedAt = Date.now();
  await withGitRefMutationLock(
    await getGitCommonDir(args.path),
    async () => {
      const result = await runGit(["switch", "-c", args.branchName], {
        cwd: args.path,
        ...signalOptions(args.signal),
      });
      emitGitOutput(args.onProgress, "git-branch", result);
    },
    signalOptions(args.signal),
  );
  await markKeptOwnedBranch(args.branchName, {
    cwd: args.sourcePath,
    ...signalOptions(args.signal),
  });
  emitStep({
    onProgress: args.onProgress,
    key: "git-branch-completed",
    text: `Created branch ${args.branchName}`,
    status: "completed",
    startedAt,
    metadata: { durationMs: Date.now() - startedAt },
  });
  await fs.writeFile(args.completionPath, `${args.branchName}\n`, "utf8");
}

async function removeDirectoryIfEmpty(pathToRemove: string): Promise<void> {
  try {
    await fs.rmdir(pathToRemove);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      ["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)
    ) {
      return;
    }

    throw error;
  }
}

async function assertWorktreeRemovable(
  identity: WorktreeIdentity,
  args: RemoveWorktreeArgs,
  options: { fetchRemotes?: boolean; remotes?: RemoteEvidence } = {},
): Promise<void> {
  const reasons =
    args.createdBy !== undefined
      ? (await inspectCreatedBy(identity, args.createdBy, args.signal)).reasons
      : await findPreservationReasons(identity, args.signal, {
          ...options,
          ...(args.testHooks?.repositoryScan !== undefined
            ? { repositoryScan: args.testHooks.repositoryScan }
            : {}),
        });
  if (reasons.length > 0) {
    throw worktreePreservedError(identity.path, reasons);
  }
}

async function removeRegisteredWorktree(
  identity: WorktreeIdentity,
  args: RemoveWorktreeArgs,
  retention: RetentionState,
  remotes: RemoteEvidence,
  bounds: TreeWalkBounds,
): Promise<RemoveWorktreeResult> {
  if (args.createdBy !== undefined) {
    const kept = await retainCreatedCopies(
      identity,
      args.createdBy,
      args.retainedRoot,
    );
    retention.retained = kept.retained;
    const retained = retention.retained;
    if (kept.reasons.length > 0) {
      throw worktreePreservedError(identity.path, [
        ...kept.reasons,
        ...(retained !== null ? [describeRetainedCopies(retained)] : []),
      ]);
    }
    if (retained !== null) {
      try {
        await assertWorktreeRemovable(identity, args, { remotes });
      } catch (error) {
        throw isWorktreePreservedError(error)
          ? new WorkspaceError(
              WORKTREE_PRESERVED_CODE,
              `${error.message} ${describeRetainedCopies(retained)}`,
              { cause: error },
            )
          : error;
      }
    }
  }
  const parentPath = path.dirname(identity.path);
  const retained = retention.retained;
  const keptNote = retained !== null ? [describeRetainedCopies(retained)] : [];
  return await withWorktreeMetadataLock(identity.commonDir, async () => {
    const quarantinedPath = path.join(
      parentPath,
      `.${path.basename(identity.path)}.removing-${randomUUID()}`,
    );
    const severedGitDir = path.join(
      path.dirname(identity.gitDir),
      `.bb-removing-${randomUUID()}`,
    );
    const originalGitdir = await fs.readFile(
      path.join(identity.gitDir, "gitdir"),
      "utf8",
    );
    const severedGitdirFile = path.join(severedGitDir, "gitdir");
    const severedGitdirContents = `${path.join(quarantinedPath, ".git")}\n`;
    for (const tree of [identity.path, identity.gitDir]) {
      const untrusted = await untrustedTimestampFilesystem(
        tree,
        args.testHooks?.timestampFilesystem,
      );
      if (untrusted !== null)
        throw worktreePreservedError(identity.path, [
          `could not check ${tree} for late changes: ${untrusted}`,
          ...keptNote,
        ]);
    }
    const finalCheckClock = (args.testHooks?.now ?? Date.now)();
    const finalCheckStartedAt = finalCheckClock - FILE_TIMESTAMP_LAG_MS;
    const trashId =
      (args.testHooks?.platform ?? process.platform) === "darwin"
        ? await sameDeviceTrashId(identity.path, args.trashRoot, keptNote)
        : null;
    await args.testHooks?.afterFinalBaseline?.(identity.path, identity.gitDir);
    await fs.rename(identity.path, quarantinedPath);
    let metadataSevered = false;
    let workspaceRemoved = false;
    let keptInTrash: string | null = null;
    try {
      try {
        await fs.rename(identity.gitDir, severedGitDir);
        metadataSevered = true;
        await fs.writeFile(severedGitdirFile, severedGitdirContents);
      } catch (error) {
        throw worktreePreservedError(identity.path, [
          `could not isolate its Git metadata for final inspection (${error instanceof Error ? error.message : String(error)})`,
        ]);
      }
      const teardownWrites = new Map([
        [
          severedGitdirFile,
          await recordOwnWrite(severedGitdirFile, severedGitdirContents),
        ],
      ]);
      const severedMetadataBaseline = await fs.lstat(severedGitDir);
      const workspaceMetadataBaseline = await fs.lstat(quarantinedPath);
      for (const renamed of [quarantinedPath, severedGitDir]) {
        const actual = (await fs.lstat(renamed, { bigint: true })).ctimeNs;
        const ctimeNs =
          args.testHooks?.renamedCtimeNs?.(renamed, actual) ?? actual;
        if (coarseFileTimestamp(ctimeNs))
          throw worktreePreservedError(identity.path, [
            `could not check ${renamed} for late changes: its filesystem records whole-second timestamps`,
            ...keptNote,
          ]);
      }
      const quarantineIdentity = {
        ...identity,
        path: quarantinedPath,
        gitDir: severedGitDir,
      };
      bounds.stage.current = "making its final check for unsaved work";
      const reasons = await findPreservationReasons(
        quarantineIdentity,
        args.signal,
        {
          gitDir: severedGitDir,
          fetchRemotes: false,
          final: true,
          remotes,
          ...(args.testHooks?.repositoryScan !== undefined
            ? { repositoryScan: args.testHooks.repositoryScan }
            : {}),
        },
      );
      if (reasons.length > 0) {
        throw worktreePreservedError(identity.path, reasons);
      }
      await args.testHooks?.afterFinalInspection?.(
        quarantinedPath,
        severedGitDir,
      );
      await args.testHooks?.afterFinalCheck?.(quarantinedPath, severedGitDir);
      if (
        await directoryTreeChangedSince(severedGitDir, finalCheckStartedAt, {
          rootMetadata: severedMetadataBaseline,
          ownWrites: teardownWrites,
        })
      ) {
        throw worktreePreservedError(identity.path, [
          "new or changed Git metadata was found after its final inspection",
          ...keptNote,
        ]);
      }
      if (trashId !== null) {
        bounds.stage.current =
          "inspecting its directory before moving it to the trash";
        const shown = (entry: string) =>
          path.join(identity.path, path.relative(quarantinedPath, entry));
        const inspectedTree = await inspectTree(
          quarantinedPath,
          {
            startedAt: finalCheckStartedAt,
            rootMetadata: {
              ctimeMs: workspaceMetadataBaseline.ctimeMs,
              mtimeMs: workspaceMetadataBaseline.mtimeMs,
            },
            onHeartbeat: args.testHooks?.onRemovalHeartbeat,
          },
          {
            entryDevice: args.testHooks?.entryDevice,
            afterDirectoryListed: args.testHooks?.afterDirectoryListed,
          },
          bounds,
        );
        if (inspectedTree.outcome.status === "stopped") {
          const killed = inspectedTree.killed;
          throw worktreePreservedError(identity.path, [
            ...keptTreeReasons(
              inspectedTree.outcome.result,
              shown,
              "new or changed data was found after its final inspection, before moving it to the trash",
              stoppedTreeReason(bounds),
            ),
            ...(killed === null
              ? []
              : [
                  `the inspection process ${killed.pid} was killed while it read ${shown(killed.entry)}`,
                ]),
            ...keptNote,
          ]);
        }
        if (
          bounds.signal?.aborted === true ||
          bounds.deadline?.signal.aborted === true
        ) {
          throw worktreePreservedError(identity.path, [
            `${stoppedTreeReason(bounds)} (it stopped at ${identity.path}, before moving it to the trash)`,
            ...keptNote,
          ]);
        }
        const inspected = inspectedTree.outcome.inspection;
        if (inspected.changed || inspected.mountedPaths.length > 0) {
          throw worktreePreservedError(identity.path, [
            ...inspected.mountedPaths.map(
              (entry) =>
                `a different filesystem is mounted here: ${path.join(identity.path, path.relative(quarantinedPath, entry))}`,
            ),
            ...(inspected.changed
              ? [
                  "new or changed data was found after its final inspection, before moving it to the trash",
                ]
              : []),
            ...keptNote,
          ]);
        }
        const trashEntry = path.join(
          args.trashRoot,
          worktreeTrashEntryName(
            trashId,
            new Date(finalCheckClock),
            inspected.fingerprint,
          ),
        );
        const renameIntoTrash = args.testHooks?.trashRename ?? fs.rename;
        try {
          await renameIntoTrash(quarantinedPath, trashEntry);
        } catch (error) {
          throw worktreePreservedError(identity.path, [
            `could not move it to the trash at ${trashEntry} (${error instanceof Error ? error.message : String(error)})`,
            ...keptNote,
          ]);
        }
        if (removalStopped(bounds)) {
          try {
            await renameIntoTrash(trashEntry, quarantinedPath);
          } catch (error) {
            keptInTrash = trashEntry;
            throw worktreePreservedError(identity.path, [
              `${stoppedTreeReason(bounds)} (it stopped while ${identity.path} moved to the trash, and could not move it back: ${error instanceof Error ? error.message : String(error)}); its directory is kept at ${trashEntry}`,
              ...keptNote,
            ]);
          }
          throw worktreePreservedError(identity.path, [
            `${stoppedTreeReason(bounds)} (it stopped while ${identity.path} moved to the trash, so it was moved back)`,
            ...keptNote,
          ]);
        }
      } else {
        bounds.stage.current = "removing its directory";
        const removed = await removeTree(
          quarantinedPath,
          {
            startedAt: finalCheckStartedAt,
            rootMetadataBaseline: {
              ctimeMs: workspaceMetadataBaseline.ctimeMs,
              mtimeMs: workspaceMetadataBaseline.mtimeMs,
            },
            onHeartbeat: args.testHooks?.onRemovalHeartbeat,
          },
          {
            afterDirectoryListed: args.testHooks?.afterDirectoryListed,
            beforeEntryRemoval: args.testHooks?.beforeEntryRemoval,
            beforeEntryRename: args.testHooks?.beforeEntryRename,
            afterEntryCheck: args.testHooks?.afterEntryCheck,
            afterEntryQuarantined: args.testHooks?.afterEntryQuarantined,
            beforeQuarantinePinLink: args.testHooks?.beforeQuarantinePinLink,
            recoveryLink: args.testHooks?.recoveryLink,
            recoveryWrite: args.testHooks?.recoveryWrite,
            beforePinCleanup: args.testHooks?.beforePinCleanup,
            createPinSuffix: args.testHooks?.createPinSuffix,
            entryDevice: args.testHooks?.entryDevice,
          },
          bounds,
        );
        if (removed.result.status === "retained") {
          throw worktreePreservedError(identity.path, [
            ...keptTreeRemovalReasons(
              removed,
              (entry) =>
                path.join(identity.path, path.relative(quarantinedPath, entry)),
              "new or changed data was found during directory removal",
              bounds,
            ),
            ...removed.result.retainedPaths.map(
              (retainedPath) =>
                `preserved entry at ${path.join(identity.path, path.relative(quarantinedPath, retainedPath))}`,
            ),
            ...keptNote,
          ]);
        }
      }
      workspaceRemoved = true;
      bounds.stage.current = "removing its Git metadata";
      const removedGitDir = await removeTree(
        severedGitDir,
        {
          startedAt: finalCheckStartedAt,
          allowQuarantinedRoot: true,
          rootMetadataBaseline: {
            ctimeMs: severedMetadataBaseline.ctimeMs,
            mtimeMs: severedMetadataBaseline.mtimeMs,
          },
          ownWrites: teardownWrites,
          onHeartbeat: args.testHooks?.onRemovalHeartbeat,
        },
        {
          afterDirectoryListed: args.testHooks?.afterDirectoryListed,
          beforeEntryRemoval: args.testHooks?.beforeEntryRemoval,
          beforeEntryRename: args.testHooks?.beforeEntryRename,
          afterEntryCheck: args.testHooks?.afterEntryCheck,
          afterEntryQuarantined: args.testHooks?.afterEntryQuarantined,
          entryDevice: args.testHooks?.entryDevice,
        },
        bounds,
      );
      if (removedGitDir.result.status === "retained") {
        throw worktreePreservedError(severedGitDir, [
          ...keptTreeRemovalReasons(
            removedGitDir,
            (entry) => entry,
            "new or changed Git metadata was found during admin-directory removal",
            bounds,
          ),
          ...removedGitDir.result.retainedPaths.map(
            (entry) => `preserved entry at ${entry}`,
          ),
          ...keptNote,
        ]);
      }
      return { retained };
    } catch (error) {
      if (!workspaceRemoved) {
        const live = await liveRemovalChild(bounds);
        if (live !== null)
          throw worktreePreservedError(identity.path, [
            `the removal process ${live.pid} has not exited, so its directory stays at ${quarantinedPath}${metadataSevered ? ` and its Git metadata at ${severedGitDir}` : ""} until it does (${error instanceof Error ? error.message : String(error)})`,
            ...keptNote,
          ]);
        if (metadataSevered) {
          try {
            await fs.writeFile(
              path.join(severedGitDir, "gitdir"),
              originalGitdir,
            );
            await fs.rename(severedGitDir, identity.gitDir);
          } catch (restoreError) {
            throw worktreePreservedError(identity.path, [
              `could not restore its Git metadata at ${identity.gitDir} (${restoreError instanceof Error ? restoreError.message : String(restoreError)})`,
              ...keptNote,
            ]);
          }
        }
        if (keptInTrash !== null) throw error;
        try {
          await fs.rename(quarantinedPath, identity.path);
        } catch (restoreError) {
          throw worktreePreservedError(identity.path, [
            `could not restore its quarantined directory at ${quarantinedPath} (${restoreError instanceof Error ? restoreError.message : String(restoreError)})`,
            ...keptNote,
          ]);
        }
      } else {
        throw worktreePreservedError(severedGitDir, [
          `the worktree directory was removed but its severed Git metadata could not be removed (${error instanceof Error ? error.message : String(error)})`,
          ...keptNote,
        ]);
      }
      if (error instanceof RetainedRecoveryError) {
        const retainedPaths = error.retainedPaths.map((retainedPath) =>
          retainedPath === quarantinedPath ||
          retainedPath.startsWith(`${quarantinedPath}${path.sep}`)
            ? `${identity.path}${retainedPath.slice(quarantinedPath.length)}`
            : retainedPath,
        );
        throw worktreePreservedError(identity.path, retainedPaths);
      }
      throw error;
    }
  });
}

async function sameDeviceTrashId(
  worktreePath: string,
  trashRoot: string,
  keptNote: readonly string[],
): Promise<string> {
  await fs.mkdir(trashRoot, { recursive: true });
  const [worktree, trash] = await Promise.all([
    fs.lstat(worktreePath),
    fs.lstat(trashRoot),
  ]);
  if (worktree.dev !== trash.dev) {
    throw worktreePreservedError(worktreePath, [
      `its trash folder ${trashRoot} is on another device (${trash.dev}) than the worktree (${worktree.dev}), and bb never copies a worktree across devices`,
      ...keptNote,
    ]);
  }
  return `${path.basename(path.dirname(worktreePath))}-${path.basename(worktreePath)}`;
}

async function findQuarantinedWorktree(
  workspacePath: string,
): Promise<string | null> {
  const parent = path.dirname(workspacePath);
  const prefix = `.${path.basename(workspacePath)}.removing-`;
  try {
    const entries = await fs.readdir(parent);
    const match = entries.find((entry) => entry.startsWith(prefix));
    return match === undefined ? null : path.join(parent, match);
  } catch {
    return null;
  }
}

export async function inspectWorktreeRemoval(args: {
  path: string;
  rootPath: string;
  signal?: AbortSignal | undefined;
}): Promise<
  { status: "removable" } | { status: "protected"; message: string }
> {
  const workspacePath = path.resolve(args.path);
  const stuck = stuckRemovalProcess(workspacePath);
  if (stuck !== null) {
    return {
      status: "protected",
      message: worktreePreservedError(workspacePath, [
        stuckRemovalReason(stuck),
      ]).message,
    };
  }
  const quarantine = await findQuarantinedWorktree(workspacePath);
  if (quarantine !== null) {
    return {
      status: "protected",
      message: worktreePreservedError(workspacePath, [
        `a prior removal attempt left recoverable data at ${quarantine}`,
      ]).message,
    };
  }
  const identified = await identifyWorktree({
    path: workspacePath,
    rootPath: args.rootPath,
    signal: args.signal,
  });
  if (identified.status === "missing") {
    return { status: "removable" };
  }
  const reasons =
    identified.status === "preserve"
      ? identified.reasons
      : await findPreservationReasons(identified.identity, args.signal, {
          untrustedRoots: [path.dirname(path.resolve(args.rootPath))],
        });
  return reasons.length === 0
    ? { status: "removable" }
    : {
        status: "protected",
        message: worktreePreservedError(workspacePath, reasons).message,
      };
}

function boundedSignal(
  signal: AbortSignal | undefined,
  deadline: RemovalDeadline | undefined,
): AbortSignal | undefined {
  if (deadline === undefined) return signal;
  return signal === undefined
    ? deadline.signal
    : AbortSignal.any([signal, deadline.signal]);
}

function deadlineError(
  error: unknown,
  args: RemoveWorktreeArgs,
  workspacePath: string,
  stage: string,
): unknown {
  if (args.deadline?.signal.aborted !== true || args.signal?.aborted === true)
    return error;
  const reason = removalDeadlineReason(args.deadline.ms);
  if (isWorktreePreservedError(error) && error.message.includes(reason))
    return error;
  return worktreePreservedError(workspacePath, [
    `${reason} (it stopped while ${stage})`,
  ]);
}

export async function removeWorktree(
  args: RemoveWorktreeArgs,
): Promise<RemoveWorktreeResult> {
  const retention = args.retention ?? { retained: null };
  const workspacePath = path.resolve(args.path);
  const bounds: TreeWalkBounds = {
    signal: args.signal,
    deadline: args.deadline,
    target: workspacePath,
    stage: { current: "starting" },
    unexitedChildren: [],
    childControls: args.testHooks?.removalChild ?? {},
  };
  const signal = boundedSignal(args.signal, args.deadline);
  const boundedArgs: RemoveWorktreeArgs = { ...args, signal };
  try {
    const stuck = stuckRemovalProcess(workspacePath);
    if (stuck !== null)
      throw worktreePreservedError(workspacePath, [stuckRemovalReason(stuck)]);
    throwIfProvisionAborted(signal);
    const parentPath = path.dirname(workspacePath);
    const quarantine = await findQuarantinedWorktree(workspacePath);
    if (quarantine !== null) {
      throw worktreePreservedError(workspacePath, [
        `a prior removal attempt left recoverable data at ${quarantine}`,
      ]);
    }
    bounds.stage.current = "identifying the worktree";
    const identified = await identifyWorktree({
      path: workspacePath,
      rootPath: args.rootPath,
      signal,
    });
    if (identified.status === "preserve") {
      throw worktreePreservedError(workspacePath, identified.reasons);
    }
    if (identified.status === "identified" && args.createdBy !== undefined) {
      throw worktreePreservedError(workspacePath, [
        `a failed create's workspace stays in place until its owner releases it and a durable retention record exists, and neither is available yet. ${args.branchName === undefined ? "Its branch is" : `Branch ${args.branchName} is`} left behind with it. Retrying this same create reuses the workspace where it is when it is still on that branch; bb does not start a second workspace or delete this one in the meantime`,
      ]);
    }
    if (identified.status === "identified") {
      const { identity } = identified;
      const removed = await tryWithCheckoutMutationLock(
        identity.path,
        async () => {
          bounds.stage.current = "fetching its remotes";
          const lease = await acquireRemoteEvidence(identity, signal, {
            untrustedRoots: [path.dirname(path.resolve(args.rootPath))],
            ...(args.fetchTimeoutMs === undefined
              ? {}
              : { fetchTimeoutMs: args.fetchTimeoutMs }),
          });
          try {
            for (const ignored of lease.evidence.ignoredConfig)
              emitOutput(
                args.onProgress,
                "git-fetch",
                `Ignored ${ignored} for the fetch`,
              );
            if (lease.evidence.bytes !== null)
              emitOutput(
                args.onProgress,
                "git-fetch",
                `Fetched its remotes into a temporary repository of ${Math.ceil(lease.evidence.bytes / 1024)} KiB, removed after the check`,
              );
            bounds.stage.current = "checking it for unsaved work";
            await assertWorktreeRemovable(identity, boundedArgs, {
              remotes: lease.evidence,
            });
            throwIfProvisionAborted(signal);
            throwIfProvisionAborted(signal);
            await assertWorktreeRemovable(identity, boundedArgs, {
              fetchRemotes: false,
              remotes: lease.evidence,
            });
            await removeRegisteredWorktree(
              identity,
              boundedArgs,
              retention,
              lease.evidence,
              bounds,
            );
            return true;
          } finally {
            await lease.release();
          }
        },
        signal,
        signalOptions(signal),
      );
      if (removed === null) {
        throw worktreePreservedError(workspacePath, [
          "its checkout lock could not be resolved",
        ]);
      }
    }
    if (args.completionPath !== undefined) {
      await fs.rm(args.completionPath, { force: true });
    }
    await removeDirectoryIfEmpty(parentPath);
    return { retained: retention.retained };
  } catch (error) {
    throw annotateRetained(
      deadlineError(error, args, workspacePath, bounds.stage.current),
      retention.retained,
    );
  }
}

function keptOwnedBranchConfigKey(branchName: string): string {
  return `branch.${branchName}.bbOwned`;
}

async function isKeptOwnedBranch(
  sourcePath: string,
  branchName: string,
): Promise<boolean> {
  const result = await runGit(
    ["config", "--type=bool", "--get", keptOwnedBranchConfigKey(branchName)],
    { cwd: sourcePath, allowFailure: true },
  );
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

async function markKeptOwnedBranch(
  branchName: string,
  gitOptions: RunGitOptions,
): Promise<void> {
  await runGit(["config", keptOwnedBranchConfigKey(branchName), "true"], {
    ...gitOptions,
    allowFailure: true,
  });
}

async function findRemoteTrackingBranch(
  sourcePath: string,
  branchName: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const remotes = (
    await runGit(["remote"], { cwd: sourcePath, ...signalOptions(signal) })
  ).stdout
    .split("\n")
    .map((remote) => remote.trim())
    .filter(Boolean);
  if (remotes.length === 0) return null;
  const candidates = remotes.map(
    (remote) => `refs/remotes/${remote}/${branchName}`,
  );
  const found = new Set(
    (
      await runGit(["for-each-ref", "--format=%(refname)", ...candidates], {
        cwd: sourcePath,
        ...signalOptions(signal),
      })
    ).stdout
      .split("\n")
      .map((ref) => ref.trim()),
  );
  const matches = candidates.filter((ref) => found.has(ref));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

const SQUASH_SEARCH_COMMIT_LIMIT = 2_000;
const SQUASH_SEARCH_PATH_LIMIT = 200;

async function readPatchId(
  patch: string,
  gitOptions: RunGitOptions,
): Promise<string[]> {
  if (patch.trim() === "") return [];
  const result = await runGit(["patch-id", "--stable"], {
    ...gitOptions,
    input: patch,
  });
  return result.stdout
    .split("\n")
    .map((line) => line.split(" ")[0] ?? "")
    .filter(Boolean);
}

async function isSquashMergedInto(args: {
  tipOid: string;
  baseOid: string;
  gitOptions: RunGitOptions;
}): Promise<boolean> {
  const { baseOid, gitOptions } = args;
  const mergeBase = await runGit(["merge-base", args.tipOid, baseOid], {
    ...gitOptions,
    allowFailure: true,
  });
  const mergeBaseOid = mergeBase.stdout.trim();
  if (mergeBase.exitCode !== 0 || mergeBaseOid === "") return false;
  const sinceBranch = Number(
    (
      await runGit(
        ["rev-list", "--count", `${mergeBaseOid}..${baseOid}`],
        gitOptions,
      )
    ).stdout.trim(),
  );
  if (sinceBranch === 0 || sinceBranch > SQUASH_SEARCH_COMMIT_LIMIT) {
    return false;
  }
  const paths = (
    await runGit(
      ["diff-tree", "-r", "-z", "--name-only", mergeBaseOid, args.tipOid],
      gitOptions,
    )
  ).stdout
    .split("\0")
    .filter(Boolean);
  if (paths.length === 0 || paths.length > SQUASH_SEARCH_PATH_LIMIT) {
    return false;
  }
  const diffArgs = ["diff-tree", "-p", "--no-color", "--no-ext-diff"];
  const [branchPatchId] = await readPatchId(
    (await runGit([...diffArgs, mergeBaseOid, args.tipOid], gitOptions)).stdout,
    gitOptions,
  );
  if (branchPatchId === undefined) return false;
  const literalPathOptions = {
    ...gitOptions,
    env: { GIT_LITERAL_PATHSPECS: "1" },
  };
  const candidates = (
    await runGit(
      [
        "rev-list",
        "--no-merges",
        `${mergeBaseOid}..${baseOid}`,
        "--",
        ...paths,
      ],
      literalPathOptions,
    )
  ).stdout.trim();
  if (candidates === "") return false;
  const candidatePatchIds = await readPatchId(
    (
      await runGit([...diffArgs, "--stdin", "--", ...paths], {
        ...literalPathOptions,
        input: `${candidates}\n`,
      })
    ).stdout,
    gitOptions,
  );
  return candidatePatchIds.includes(branchPatchId);
}

export type OwnedBranchCleanup =
  | "deleted"
  | "missing"
  | "checked-out"
  | "unpushed-commits"
  | "repository-missing";

async function hasCommitsOnlyOnBranch(args: {
  tipOid: string;
  baseBranch: string | null;
  gitOptions: RunGitOptions;
}): Promise<boolean> {
  const baseRef =
    args.baseBranch === null
      ? null
      : (await resolveBranchRef(args.gitOptions.cwd, args.baseBranch)).ref;
  const base =
    baseRef === null
      ? null
      : await runGit(
          ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`],
          { ...args.gitOptions, allowFailure: true },
        );
  const baseOid =
    base !== null && base.exitCode === 0 && base.stdout.trim() !== ""
      ? base.stdout.trim()
      : null;
  const unique = await runGit(
    [
      "rev-list",
      "--count",
      args.tipOid,
      "--not",
      "--tags",
      "--remotes",
      ...(baseOid === null ? [] : [baseOid]),
    ],
    args.gitOptions,
  );
  if (Number(unique.stdout.trim()) === 0) return false;
  return (
    baseOid === null ||
    !(await isSquashMergedInto({
      tipOid: args.tipOid,
      baseOid,
      gitOptions: args.gitOptions,
    }))
  );
}

function ownedBranchCleanupMessage(
  outcome: OwnedBranchCleanup,
  branchName: string,
): string | null {
  switch (outcome) {
    case "deleted":
      return `Deleted branch ${branchName}`;
    case "checked-out":
      return `Kept branch ${branchName} because another worktree has it checked out`;
    case "unpushed-commits":
      return `Kept branch ${branchName} because it has commits that are on no remote or tag, not in its base, and not squash-merged into its base`;
    case "missing":
    case "repository-missing":
      return null;
  }
}

export async function deleteOwnedBranch(args: {
  repositoryPath: string;
  branchName: string;
  baseBranch: string | null;
  onProgress?: ProgressCallback | undefined;
  signal?: AbortSignal | undefined;
}): Promise<OwnedBranchCleanup> {
  const outcome = await cleanUpOwnedBranch(args);
  const message = ownedBranchCleanupMessage(outcome, args.branchName);
  if (message !== null) emitOutput(args.onProgress, "branch-cleanup", message);
  return outcome;
}

async function cleanUpOwnedBranch(args: {
  repositoryPath: string;
  branchName: string;
  baseBranch: string | null;
  signal?: AbortSignal | undefined;
}): Promise<OwnedBranchCleanup> {
  throwIfProvisionAborted(args.signal);
  const gitOptions: RunGitOptions = {
    cwd: args.repositoryPath,
    ...signalOptions(args.signal),
  };
  try {
    await fs.access(args.repositoryPath);
  } catch {
    return "repository-missing";
  }
  const commonDirResult = await runGit(["rev-parse", "--git-common-dir"], {
    ...gitOptions,
    allowFailure: true,
  });
  if (commonDirResult.exitCode !== 0) return "repository-missing";
  const commonDir = path.resolve(
    args.repositoryPath,
    commonDirResult.stdout.trim(),
  );
  const ref = `refs/heads/${args.branchName}`;
  const tip = await runGit(
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { ...gitOptions, allowFailure: true },
  );
  const tipOid = tip.stdout.trim();
  if (tip.exitCode !== 0 || tipOid === "") return "missing";
  if (
    await hasCommitsOnlyOnBranch({
      tipOid,
      baseBranch: args.baseBranch,
      gitOptions,
    })
  ) {
    await markKeptOwnedBranch(args.branchName, gitOptions);
    return "unpushed-commits";
  }
  return withWorktreeMetadataLock(
    commonDir,
    async (): Promise<OwnedBranchCleanup> => {
      if (
        (await findWorktreeForBranch(
          args.repositoryPath,
          args.branchName,
          signalOptions(args.signal),
        )) !== null
      ) {
        await markKeptOwnedBranch(args.branchName, gitOptions);
        return "checked-out";
      }
      throwIfProvisionAborted(args.signal);
      const deleted = await runGit(["update-ref", "-d", ref, tipOid], {
        ...gitOptions,
        allowFailure: true,
      });
      if (deleted.exitCode !== 0) {
        throw new WorkspaceError(
          "git_command_failed",
          `Branch ${args.branchName} changed while bb was checking it: ${deleted.stderr.trim()}`,
        );
      }
      await runGit(
        ["config", "--remove-section", `branch.${args.branchName}`],
        { ...gitOptions, allowFailure: true },
      );
      return "deleted";
    },
    args.signal,
  );
}

export async function listGitWorktrees(args: {
  sourcePath: string;
  signal?: AbortSignal;
}): Promise<GitWorktreeEntry[]> {
  const result = await runGit(["worktree", "list", "--porcelain", "-z"], {
    cwd: args.sourcePath,
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
  });
  return parseWorktreeListPorcelain(result.stdout);
}

export async function listAdoptableWorktrees(args: {
  sourcePath: string;
  managedRoot: string;
  signal?: AbortSignal;
}): Promise<GitWorktreeEntry[]> {
  const entries = await listGitWorktrees(args);
  return selectAdoptableWorktrees({
    entries,
    managedRoot: await realpathOrResolved(args.managedRoot),
  });
}

export async function resolveAdoptableWorktree(args: {
  sourcePath: string;
  path: string;
  managedRoot: string;
  signal?: AbortSignal;
}): Promise<
  | { status: "resolved"; path: string; branch: string | null }
  | { status: "failed"; message: string }
> {
  const adoptable = await listAdoptableWorktrees(args);
  const entry = findWorktreeEntry(
    adoptable,
    await realpathOrResolved(args.path),
  );
  if (entry === null) {
    return {
      status: "failed",
      message: `${args.path} is not a worktree of this repository that bb can adopt.`,
    };
  }
  if (entry.prunable) {
    return {
      status: "failed",
      message: `${args.path} is a prunable worktree; run \`git worktree prune\` or repair it first.`,
    };
  }
  return { status: "resolved", path: entry.path, branch: entry.branch };
}
