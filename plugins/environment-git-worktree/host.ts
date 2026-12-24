import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createHostProgress } from "bb-environment-provider-host/progress";
import { emitOutput } from "bb-environment-provider-host/transcript";
import {
  REMOVE_DEADLINE_MS,
  removalDeadlineReason,
} from "bb-environment-provider-host/remove-timeout";
import { worktreeHostContract, worktreeHostSignals } from "./contract.js";
import {
  ensureGitRepo,
  readDefaultBranchRefs,
  WorkspaceError,
} from "bb-environment-provider-host/git";
import {
  resolveDefaultWorktreeBaseBranch,
  resolveWorktreeBaseBranch,
} from "./host/base-branch.js";
import {
  createFolderWorktrees,
  listFolderRepositories,
} from "./host/folders.js";
import {
  resolveFolderWorktreePaths,
  resolveManagedEnvironmentRoot,
  resolveWorktreeChildPath,
  resolveRetainedRoot,
  resolveTrashRoot,
  resolveWorktreesRoot,
  resolveWorktreeAttemptRoot,
  resolveWorktreeTargetPath,
} from "./host/paths.js";
import {
  claimPoolMember,
  nameHandedOffBranch,
  refreshDefaultBase,
  restorePoolMember,
} from "./host/handoff.js";
import {
  createWorktree,
  deleteOwnedBranch,
  inspectWorktreeRemoval,
  listAdoptableWorktrees,
  nameWorktreeBranch,
  readNamedWorktreeBranch,
  removeWorktree,
  resolveAdoptableWorktree,
} from "./host/worktree.js";
import { classifyCreateFailure } from "./host/create-failure.js";
import {
  clearFetchMemoWhenAborted,
  isWorktreePreservedError,
  worktreeHolderScopeNotice,
} from "./host/worktree-preservation.js";

export { setTestWorktreeHolderScan } from "./host/worktree-preservation.js";

let testRemoveDeadlineMs: number | undefined;

export function setTestRemoveDeadline(milliseconds: number | undefined): void {
  testRemoveDeadlineMs = milliseconds;
}

function completionPathForWorktree(worktreePath: string): string {
  return `${worktreePath}.completed`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface RemovalOutcome {
  removed: string[];
  kept: string[];
  unknown: string[];
  untouched: string[];
}

function describeRemovalOutcome(outcome: RemovalOutcome): string {
  const lines = ["Worktree removal stopped part-way."];
  if (outcome.removed.length > 0) {
    lines.push(`Removed: ${outcome.removed.join(", ")}.`);
  }
  if (outcome.kept.length > 0) {
    lines.push(...outcome.kept);
  }
  if (outcome.unknown.length > 0) {
    lines.push(`Unknown state after an error: ${outcome.unknown.join("; ")}.`);
  }
  if (outcome.untouched.length > 0) {
    lines.push(`Not attempted: ${outcome.untouched.join(", ")}.`);
  }
  return lines.join("\n");
}

async function findProtectedTargets(
  targets: readonly string[],
  attemptRoot: string,
  signal: AbortSignal,
): Promise<string[]> {
  const refusals: string[] = [];
  for (const target of targets) {
    const inspection = await inspectWorktreeRemoval({
      path: target,
      rootPath: attemptRoot,
      signal,
    });
    if (inspection.status === "protected") {
      refusals.push(inspection.message);
    }
  }
  return refusals;
}

async function childWorktreePaths(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .sort((left, right) => (left.name < right.name ? -1 : 1))
      .map((entry) =>
        resolveWorktreeChildPath({
          environmentRoot: root,
          childName: entry.name,
        }),
      );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function environmentWorktreePaths(args: {
  dataDir: string;
  pathKey: string;
  path: string | null;
}): Promise<string[]> {
  if (args.path === null) {
    return childWorktreePaths(resolveWorktreeAttemptRoot(args));
  }
  const root = resolveManagedEnvironmentRoot({
    dataDir: args.dataDir,
    worktreePath: args.path,
  });
  const mainPath = path.resolve(args.path);
  if (root === null) return [mainPath];
  return [
    mainPath,
    ...(await childWorktreePaths(root)).filter((child) => child !== mainPath),
  ];
}

export function createWorktreeHostEntry() {
  return experimental_defineHostEntry({
    contract: worktreeHostContract,
    experimental_signals: worktreeHostSignals,
    handlers: {
      async defaultBaseBranch(input) {
        const repo = await ensureGitRepo(input.sourcePath);
        const refs = await readDefaultBranchRefs(repo);
        return {
          branch: resolveDefaultWorktreeBaseBranch({
            defaultBranch: refs.defaultBranch ?? null,
            originDefaultBranch: refs.originDefaultBranch ?? null,
            defaultBranchRelation: refs.defaultBranchRelation ?? null,
          }),
        };
      },
      async listWorktrees(input, context) {
        const worktrees = await listAdoptableWorktrees({
          sourcePath: input.sourcePath,
          managedRoot: resolveWorktreesRoot(context.experimental_paths.dataDir),
        });
        return {
          worktrees: worktrees.map((entry) => ({
            path: entry.path,
            branch: entry.branch,
            locked: entry.locked,
            prunable: entry.prunable,
          })),
        };
      },
      async resolveExistingWorktree(input, context) {
        return resolveAdoptableWorktree({
          sourcePath: input.sourcePath,
          path: input.path,
          managedRoot: resolveWorktreesRoot(context.experimental_paths.dataDir),
        });
      },
      async refreshPoolBase(input, context) {
        return refreshDefaultBase({
          sourcePath: input.sourcePath,
          memberPaths: input.memberPaths,
          signal: context.signal,
        });
      },
      async restorePoolMember(input, context) {
        return restorePoolMember({
          sourcePath: input.sourcePath,
          path: input.path,
          placeholder: input.placeholder,
          signal: context.signal,
        });
      },
      async claimPoolMember(input, context) {
        return claimPoolMember({
          sourcePath: input.sourcePath,
          path: input.path,
          placeholder: input.placeholder,
          base: input.base,
          checkTimeoutMs: input.checkTimeoutMs,
          signal: context.signal,
        });
      },
      async nameHandedOffBranch(input, context) {
        await nameHandedOffBranch({
          path: input.path,
          fromBranch: input.fromBranch,
          toBranch: input.toBranch,
          completionPath: completionPathForWorktree(input.path),
          signal: context.signal,
        });
        return null;
      },
      async create(input, context) {
        const targetPath = resolveWorktreeTargetPath({
          dataDir: context.experimental_paths.dataDir,
          pathKey: input.pathKey,
          sourcePath: input.sourcePath,
        });
        try {
          const baseBranch = await resolveWorktreeBaseBranch(
            input.sourcePath,
            input.baseBranch,
          );
          const created = await createWorktree({
            sourcePath: input.sourcePath,
            targetPath,
            completionPath: completionPathForWorktree(targetPath),
            ownWorktreesRoot: resolveWorktreesRoot(
              context.experimental_paths.dataDir,
            ),
            retainedRoot: resolveRetainedRoot(
              context.experimental_paths.dataDir,
            ),
            trashRoot: resolveTrashRoot(context.experimental_paths.dataDir),
            branchName: input.branchName,
            baseBranch,
            branchMode: input.branchMode,
            role: "workspace",
            ...(input.previousAttempt !== undefined
              ? {
                  previousAttempt: {
                    ...input.previousAttempt,
                    pathsForAttempt: (attempt: number) =>
                      (attempt <= 1
                        ? [
                            input.previousAttempt!.threadId,
                            `${input.previousAttempt!.threadId}-1`,
                          ]
                        : [`${input.previousAttempt!.threadId}-${attempt}`]
                      ).map((pathKey) =>
                        resolveWorktreeTargetPath({
                          dataDir: context.experimental_paths.dataDir,
                          pathKey,
                          sourcePath: input.sourcePath,
                        }),
                      ),
                  },
                }
              : {}),
            onProgress: createHostProgress({
              operationId: input.operationId,
              emit: (payload) =>
                context.experimental_emitSignal("progress", payload),
            }),
            signal: context.signal,
          });
          return {
            status: "created",
            path: created.path,
            baseBranch: baseBranch?.ref ?? null,
            ownsBranch: created.ownsBranch,
          } as const;
        } catch (error) {
          if (context.signal.aborted) throw error;
          return {
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
            kept: classifyCreateFailure(error, targetPath),
          } as const;
        }
      },

      async listFolderRepositories(input, context) {
        return {
          paths: await listFolderRepositories({
            paths: input.paths,
            signal: context.signal,
          }),
        };
      },

      async createFolders(input, context) {
        try {
          const targetPaths = resolveFolderWorktreePaths({
            dataDir: context.experimental_paths.dataDir,
            mainPath: input.path,
            sourcePaths: input.folders,
          });
          const folders = await createFolderWorktrees({
            mainSourcePath: input.sourcePath,
            ownWorktreesRoot: resolveWorktreesRoot(
              context.experimental_paths.dataDir,
            ),
            folders: input.folders.map((sourcePath, index) => {
              const targetPath = targetPaths[index] ?? input.path;
              return {
                sourcePath,
                targetPath,
                completionPath: completionPathForWorktree(targetPath),
              };
            }),
            branchName: input.branchName,
            branchMode: input.branchMode,
            onProgress: createHostProgress({
              operationId: input.operationId,
              emit: (payload) =>
                context.experimental_emitSignal("progress", payload),
            }),
            signal: context.signal,
          });
          return { status: "created", folders } as const;
        } catch (error) {
          if (context.signal.aborted) throw error;
          return {
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          } as const;
        }
      },

      async nameBranch(input, context) {
        try {
          await nameWorktreeBranch({
            sourcePath: input.sourcePath,
            path: input.path,
            completionPath: completionPathForWorktree(input.path),
            ownWorktreesRoot: resolveWorktreesRoot(
              context.experimental_paths.dataDir,
            ),
            branchName: input.branchName,
            onProgress: createHostProgress({
              operationId: input.operationId,
              emit: (payload) =>
                context.experimental_emitSignal("progress", payload),
            }),
            signal: context.signal,
          });
          return { status: "named" } as const;
        } catch (error) {
          if (context.signal.aborted) throw error;
          return {
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          } as const;
        }
      },

      async remove(input, context) {
        clearFetchMemoWhenAborted(context.lifecycle.signal);
        try {
          const dataDir = context.experimental_paths.dataDir;
          const attemptRoot =
            input.path === null
              ? resolveWorktreeAttemptRoot({
                  dataDir,
                  pathKey: input.pathKey,
                })
              : (resolveManagedEnvironmentRoot({
                  dataDir,
                  worktreePath: input.path,
                }) ??
                resolveWorktreeAttemptRoot({
                  dataDir,
                  pathKey: input.pathKey,
                }));
          const deadlineMs = testRemoveDeadlineMs ?? REMOVE_DEADLINE_MS;
          const deadline = {
            signal: AbortSignal.timeout(deadlineMs),
            ms: deadlineMs,
          };
          const targets = await environmentWorktreePaths({
            dataDir,
            pathKey: input.pathKey,
            path: input.path,
          });
          let refusals: string[];
          try {
            refusals = await findProtectedTargets(
              targets,
              attemptRoot,
              AbortSignal.any([context.signal, deadline.signal]),
            );
          } catch (error) {
            if (context.signal.aborted || !deadline.signal.aborted) throw error;
            refusals = [];
          }
          if (deadline.signal.aborted && !context.signal.aborted) {
            return {
              status: "retained",
              message: `${removalDeadlineReason(deadlineMs)} (it stopped while checking the worktrees before removal)`,
            } as const;
          }
          if (refusals.length > 0) {
            return {
              status: "retained",
              message: refusals.join("\n"),
            } as const;
          }
          const outcome: RemovalOutcome = {
            removed: [],
            kept: [],
            unknown: [],
            untouched: [],
          };
          const onProgress = createHostProgress({
            operationId: input.operationId,
            emit: (payload) =>
              context.experimental_emitSignal("progress", payload),
          });
          const namedBranches: string[] = [];
          for (const [index, target] of targets.entries()) {
            try {
              const completionPath = completionPathForWorktree(target);
              const named = await readNamedWorktreeBranch(completionPath);
              await removeWorktree({
                path: target,
                rootPath: attemptRoot,
                trashRoot: resolveTrashRoot(dataDir),
                completionPath,
                onProgress,
                signal: context.signal,
                deadline,
              });
              if (named !== null && named !== input.ownedBranch?.name) {
                namedBranches.push(named);
              }
              outcome.removed.push(target);
            } catch (error) {
              if (context.signal.aborted) throw error;
              if (isWorktreePreservedError(error)) {
                outcome.kept.push(error.message);
                continue;
              }
              outcome.unknown.push(`${target} (${describeError(error)})`);
              outcome.untouched.push(...targets.slice(index + 1));
              break;
            }
          }
          let result:
            | { status: "removed"; message?: string }
            | { status: "retained" | "failed"; message: string };
          if (outcome.kept.length === 0 && outcome.unknown.length === 0) {
            const notice = worktreeHolderScopeNotice();
            result = {
              status: "removed",
              ...(targets.length > 0 && notice !== null
                ? { message: notice }
                : {}),
            } as const;
          } else if (outcome.kept.length > 0 && outcome.unknown.length === 0) {
            result = {
              status: "retained",
              message: describeRemovalOutcome(outcome),
            } as const;
          } else {
            result = {
              status: "failed",
              message: describeRemovalOutcome(outcome),
            } as const;
          }
          if (result.status !== "removed") return result;
          const ownedBranch = input.ownedBranch;
          const ownedBranches = [
            ...(ownedBranch === null
              ? []
              : [ownedBranch.name, ...namedBranches].map((name) => ({
                  ...ownedBranch,
                  name,
                }))),
            ...input.folderBranches,
          ];
          for (const branch of ownedBranches) {
            try {
              await deleteOwnedBranch({
                repositoryPath: branch.repositoryPath,
                branchName: branch.name,
                baseBranch: branch.baseBranch,
                onProgress,
                signal: context.signal,
              });
            } catch (error) {
              if (context.signal.aborted) throw error;
              emitOutput(
                onProgress,
                "branch-cleanup",
                `Kept branch ${branch.name}: ${describeError(error)}`,
              );
            }
          }
          return result;
        } catch (error) {
          if (context.signal.aborted) throw error;
          return { status: "failed", message: describeError(error) } as const;
        }
      },
    },
  });
}

export default createWorktreeHostEntry();
