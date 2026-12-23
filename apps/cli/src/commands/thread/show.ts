import { outputJson, printJsonResult } from "../../command-result.js";
import {
  GIT_PLUGIN_ID,
  type WorkspaceDiffTarget,
  resolveEnvironmentMergeBaseBranch,
  tokenBreakdownLabels,
  estimateCompactionSavings,
  summarizeTokenWeather,
  type Environment,
  type ResolvedThreadExecutionOptions,
  type ThreadEventRow,
  type ThreadTimelinePendingTodos,
} from "@bb/domain";
import { isInboxQueuedMessageWait } from "@bb/domain/queued-message-inbox";
import {
  type ThreadGitDiffResponse,
  type WorkspaceStatus,
  gitDiffResultSchema,
  gitStatusResultSchema,
} from "bb-plugin-bb--git/contract";
import { prependOlderTimelineRows } from "@bb/client-core";
import { Command, Option } from "commander";
import {
  formatThreadTimelineText,
  type ThreadTimelineTextFormat,
} from "@bb/thread-view";
import {
  BbHttpError,
  type BbSdk,
  type NativeTerminalThreadResult,
  type ThreadGetResult,
  type ThreadExecutionProfileResult,
  type ThreadChildSummaryResult,
  type ThreadSpendSummaryResult,
} from "@bb/sdk";
import {
  environmentPullRequestSchema,
  type PullRequest,
} from "bb-plugin-bb--github-pr-status/contract";
import { GITHUB_PR_STATUS_PLUGIN_ID } from "bb-plugin-bb--github-pr-status/read-contract";
import { z } from "zod";
import {
  type ThreadFailedTurn,
  type ThreadTimelineResponse,
  type TimelineConversationRow,
  THREAD_EVENT_LIST_PAGE_SIZE,
  THREAD_MESSAGE_CONTEXT_LIMIT,
} from "@bb/server-contract";
import { action } from "../../action.js";
import { createCliBbSdk } from "../../client.js";
import { getErrorMessage, requireThreadIdOrSelf } from "../helpers.js";
import {
  type ThreadEnvironmentInfo,
  fetchEnvironmentInfo,
  printEnvironmentInfo,
} from "../environment-helpers.js";
import { fetchThreadPendingTodos, printPendingTodos } from "./pending-todos.js";

interface ThreadShowCommandOptions {
  self?: boolean;
  workStatus?: boolean;
  gitDiff?: boolean;
  diffTarget?: string;
  diffSha?: string;
  diffMergeBase?: string;
  json?: boolean;
  usage?: boolean;
}

interface ThreadLogCommandOptions {
  self?: boolean;
  json?: boolean;
  format?: string;
  limit?: string;
  afterSeq?: string;
  all?: boolean;
  message?: string;
  context?: string;
}

const THREAD_LOG_DEFAULT_EVENT_LIMIT = 100;
const THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX = 100;

interface ThreadOutputCommandOptions {
  json?: boolean;
  self?: boolean;
}

interface HeldInboxMessage {
  id: string;
  senderThreadId: string | null;
  preview: string;
  deliverBy: number | null;
}

interface ThreadStatusPayload {
  lastError?: string | null;
  thread: ThreadGetResult;
  executionOptions: ResolvedThreadExecutionOptions | null;
  heldMessages?: HeldInboxMessage[];
}

async function fetchHeldInboxMessages(
  sdk: ReturnType<typeof createCliBbSdk>,
  threadId: string,
): Promise<HeldInboxMessage[]> {
  const rows = await sdk.threads.queuedMessages.list({ threadId });
  return rows
    .filter((row) => isInboxQueuedMessageWait(row.waitingOn))
    .map((row) => {
      const text = row.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(" ")
        .trim();
      return {
        id: row.id,
        senderThreadId: row.senderThreadId ?? null,
        preview: text === "" ? "(no text)" : text,
        deliverBy: row.sendAt,
      };
    });
}

type ThreadShowEnvironmentJsonPayload = Environment & {
  pullRequest: ThreadShowPullRequestPayload;
};

interface ThreadShowWorkEnvironment {
  id: string;
  pullRequest: ThreadShowPullRequestPayload;
}

interface ThreadShowJsonPayload extends ThreadStatusPayload {
  environment: ThreadShowEnvironmentJsonPayload | null;
  workEnvironments: ThreadShowWorkEnvironment[];
  pendingTodos: ThreadTimelinePendingTodos | null;
  execution: ThreadExecutionProfileResult | null;
  nativeTerminal?: NativeTerminalThreadResult | null;
  childSummary: ThreadChildSummaryResult | null;
  spendSummary: ThreadSpendSummaryResult | null;
  usageTimeline?: ThreadTimelineResponse | null;
  workStatus?: WorkspaceStatus | null;
  gitDiff?: ThreadGitDiffResponse | null;
}

interface ThreadShowPullRequestPayload {
  status: "available" | "none" | "unavailable";
  pullRequest: PullRequest | null;
  message?: string;
}

type FetchedWorkStatus =
  | { available: true; status: WorkspaceStatus }
  | { available: false; message: string };

type FetchedGitDiff =
  | { available: true; diff: ThreadGitDiffResponse }
  | { available: false; message: string };

type FetchedPullRequest = ThreadShowPullRequestPayload;

type CliEnvironmentDiffQuery =
  | { target: "uncommitted" }
  | { mergeBaseBranch?: string; target: "branch_committed" }
  | { mergeBaseBranch?: string; target: "all" }
  | { sha: string; target: "commit" };

async function fetchWorkStatus(args: {
  environmentId: string;
  mergeBaseBranch: string;
  sdk: BbSdk;
}): Promise<FetchedWorkStatus> {
  const environmentStatus = await args.sdk.plugins.callRpc({
    pluginId: GIT_PLUGIN_ID,
    method: "workspaceStatus",
    input: {
      environmentId: args.environmentId,
      mergeBaseBranch: args.mergeBaseBranch,
    },
    outputSchema: gitStatusResultSchema,
  });
  if (environmentStatus.outcome === "available") {
    return { available: true, status: environmentStatus.workspace };
  }
  if (environmentStatus.outcome === "not_applicable") {
    return { available: false, message: environmentStatus.message };
  }
  return { available: false, message: environmentStatus.failure.message };
}

async function fetchGitDiff(args: {
  environmentId: string;
  target: WorkspaceDiffTarget;
  sdk: BbSdk;
}): Promise<FetchedGitDiff> {
  const environmentDiff = await args.sdk.plugins.callRpc({
    pluginId: GIT_PLUGIN_ID,
    method: "diff",
    input: { environmentId: args.environmentId, target: args.target },
    outputSchema: gitDiffResultSchema,
  });
  if (environmentDiff.outcome === "available") {
    return { available: true, diff: environmentDiff.diff };
  }
  if (environmentDiff.outcome === "not_applicable") {
    return { available: false, message: environmentDiff.message };
  }
  return { available: false, message: environmentDiff.failure.message };
}

async function fetchPullRequest(args: {
  environmentId: string;
  sdk: BbSdk;
}): Promise<FetchedPullRequest> {
  try {
    const rows = await args.sdk.plugins.callRpc({
      pluginId: GITHUB_PR_STATUS_PLUGIN_ID,
      method: "pullRequests",
      input: { keys: [args.environmentId] },
      outputSchema: z.record(z.string(), environmentPullRequestSchema),
    });
    const response = rows[args.environmentId] ?? { outcome: "absent" };
    if (response.outcome === "available") {
      return {
        status: "available",
        pullRequest: response.pullRequest,
      };
    }
    if (response.outcome === "unavailable") {
      return {
        status: "unavailable",
        pullRequest: null,
        message: response.message,
      };
    }
    return {
      status: "none",
      pullRequest: null,
    };
  } catch (err) {
    return {
      status: "unavailable",
      pullRequest: null,
      message: getErrorMessage(err),
    };
  }
}

function threadShowEnvironmentJson(
  environment: Environment | null,
  pullRequest: FetchedPullRequest | null,
): ThreadShowEnvironmentJsonPayload | null {
  if (!environment) {
    return null;
  }
  return {
    ...environment,
    pullRequest: pullRequest ?? {
      status: "unavailable",
      pullRequest: null,
      message: "Pull request lookup was not run.",
    },
  };
}

function usedDeprecatedGitFlags(opts: ThreadShowCommandOptions): string[] {
  return [
    opts.workStatus && "--work-status",
    opts.gitDiff && "--git-diff",
    opts.diffTarget !== undefined && "--diff-target",
    opts.diffSha !== undefined && "--diff-sha",
    opts.diffMergeBase !== undefined && "--diff-merge-base",
  ].filter((flag): flag is string => typeof flag === "string");
}

function deprecatedGitFlagsNotice(args: {
  opts: ThreadShowCommandOptions;
  usedFlags: string[];
  environmentId: string | null;
  environmentMergeBaseBranch: string | undefined;
}): string {
  const { opts, usedFlags } = args;
  const environmentId = args.environmentId ?? "<environment-id>";
  const json = opts.json ? " --json" : "";
  const commands: string[] = [];
  if (opts.workStatus) {
    commands.push(
      `bb git status ${environmentId} --merge-base-branch ${args.environmentMergeBaseBranch ?? "<branch>"}${json}`,
    );
  }
  if (usedFlags.some((flag) => flag !== "--work-status")) {
    const target = (opts.diffTarget ?? "all").trim();
    const targetArgs =
      target === "commit"
        ? ` --sha ${opts.diffSha ?? "<sha>"}`
        : target === "uncommitted"
          ? ""
          : ` --merge-base-branch ${opts.diffMergeBase ?? args.environmentMergeBaseBranch ?? "<branch>"}`;
    commands.push(
      `bb git diff ${environmentId} --target ${target}${targetArgs}${json}`,
    );
  }
  return [
    `bb thread show ${usedFlags.join(", ")} ${usedFlags.length === 1 ? "is" : "are"} deprecated and will be removed. Use:`,
    ...commands.map((command) => `  ${command}`),
  ].join("\n");
}

export function printNativeSession(
  nativeTerminal: NativeTerminalThreadResult,
): void {
  console.log("  Native session:");
  console.log(
    `    Provider: ${nativeTerminal.displayName} (${nativeTerminal.providerId})`,
  );
  console.log(
    `    Model:    ${nativeTerminal.model ?? "(provider default)"}`,
  );
  console.log(
    `    Session:  ${nativeTerminal.nativeSessionId ?? "(not yet recorded)"}`,
  );
  console.log(
    `    Terminal: ${nativeTerminal.terminal ? `${nativeTerminal.terminal.id} (${nativeTerminal.terminal.status})` : "none (closed)"}`,
  );
}

export function printExecutionProfile(
  execution: ThreadExecutionProfileResult | null,
): void {
  if (execution === null) return;
  const describe = (value: {
    model: string;
    reasoningLevel: string;
    permissionMode: string;
    serviceTier: string;
  }) =>
    `${value.model} · ${value.reasoningLevel} · ${value.permissionMode} · ${value.serviceTier}`;
  console.log("  Execution:");
  console.log(
    `    Next turn:      ${execution.nextTurn ? describe(execution.nextTurn) : "(none)"}`,
  );
  const { model, reasoningLevel } = execution.overrides;
  console.log(
    `    Overrides:      ${model === null && reasoningLevel === null ? "none (defaults apply)" : `model ${model ?? "default"} · reasoning ${reasoningLevel ?? "default"}`}`,
  );
  if (
    model !== null &&
    execution.nextTurn !== null &&
    model !== execution.nextTurn.model
  ) {
    console.log(
      `    Model comparison: stored override ${model}; next turn ${execution.nextTurn.model}`,
    );
  }
  console.log(
    `    Last requested: ${execution.lastRequested ? describe(execution.lastRequested) : "(no turn yet)"}`,
  );
  const { executed } = execution;
  if (executed === null) {
    console.log(
      "    Last provider report: current model unknown (not reported by the provider)",
    );
    return;
  }
  const report = `${executed.model} · ${executed.reasoningLevel ?? "unreported"} · ${executed.permissionMode ?? "unreported"} · ${executed.serviceTier ?? "unreported"}`;
  const requestedModel = execution.lastRequested?.model;
  const status =
    requestedModel !== undefined && requestedModel !== executed.model
      ? `stale; current requested model ${requestedModel} is unconfirmed`
      : "last provider-reported session settings";
  console.log(`    Last provider report: ${status}: ${report}`);
}

function compactTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return "unavailable";
  return new Intl.NumberFormat("en", {
    maximumFractionDigits: 1,
    notation: "compact",
  }).format(value);
}

function printSpendSummary(summary: ThreadSpendSummaryResult): void {
  const total = summary.total;
  const labels = tokenBreakdownLabels(total.reasoningOutputTokens);
  const render = (value: number | null, partial = false): string => {
    const formatted = compactTokenCount(value);
    return partial && value !== null
      ? `≥ ${formatted} (partial history)`
      : formatted;
  };
  const reasoning =
    total.reasoningOutputTokens === null || total.reasoningOutputTokens === 0
      ? labels.reasoning
      : `${labels.reasoning} ${render(total.reasoningOutputTokens, !summary.historyComplete)}`;
  console.log("");
  console.log("Token usage:");
  console.log(
    `  Thread: ${labels.input} ${render(total.inputTokens, !summary.historyComplete)} · Out ${render(total.outputTokens, !summary.historyComplete)} · ${reasoning} · ${labels.cache} ${render(total.cachedInputTokens, !summary.historyComplete)} · Σ ${render(total.totalTokens, !summary.historyComplete)}`,
  );
  for (const turn of summary.turns) {
    const turnReasoning =
      total.reasoningOutputTokens === 0
        ? labels.reasoning
        : turn.reasoningOutputTokens === null
          ? tokenBreakdownLabels(null).reasoning
          : `${tokenBreakdownLabels(turn.reasoningOutputTokens).reasoning} ${compactTokenCount(turn.reasoningOutputTokens)}`;
    console.log(
      `  Turn ${turn.turnId}: ${labels.input} ${compactTokenCount(turn.inputTokens)} · Out ${compactTokenCount(turn.outputTokens)} · ${turnReasoning} · ${labels.cache} ${compactTokenCount(turn.cachedInputTokens)} · Σ ${compactTokenCount(turn.totalTokens)}`,
    );
  }
}

function printTokenWeather(
  summary: ThreadSpendSummaryResult,
  timeline: ThreadTimelineResponse | null,
): void {
  const providerId = summary.providerId ?? "unknown";
  const turns = [...summary.turns].reverse().map((turn) => ({
    ...turn,
    model: turn.model ?? null,
    providerId,
  }));
  const contextUsage = timeline?.contextWindowUsage;
  const contextFill = contextUsage
    ? contextUsage.usedTokens / contextUsage.modelContextWindow
    : null;
  const weather = summarizeTokenWeather({
    contextFill,
    totals: summary.total,
    turns,
  });
  const compactionTurnIds = (timeline?.rows ?? []).flatMap((row) =>
    row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind === "compaction" &&
    row.turnId !== null
      ? [row.turnId]
      : [],
  );
  const compactions = estimateCompactionSavings({
    compactionTurnIds,
    turns,
  });
  console.log(`  History: ${summary.historyComplete ? "complete" : "partial"}`);
  console.log(
    `  Weather: ${weather.weather} · cache reuse ${weather.cacheReuseShare === null ? "unavailable" : `${Math.round(weather.cacheReuseShare * 100)}%`} · context fill ${contextFill === null ? "unavailable" : `${Math.round(contextFill * 100)}%`}`,
  );
  console.log(
    `  Fresh input median/range: ${weather.medianFreshInput?.toLocaleString("en") ?? "unavailable"} / ${weather.rangeFreshInput ? `${weather.rangeFreshInput.min.toLocaleString("en")}–${weather.rangeFreshInput.max.toLocaleString("en")}` : "unavailable"}`,
  );
  for (const turn of weather.turns) {
    const change =
      turn.freshInputChange === null
        ? "no same-model baseline"
        : `${turn.freshInputChange >= 0 ? "+" : ""}${Math.round(turn.freshInputChange * 100)}% vs ${turn.sameModelMedian?.toLocaleString("en") ?? "unavailable"}`;
    console.log(
      `  Turn ${turn.turnId}: ${turn.providerId} / ${turn.model ?? "unknown model"} · ${turn.weather} · fresh input ${compactTokenCount(turn.inputTokens)} · ${change}`,
    );
  }
  console.log(
    "  Rules: overall weather follows durable thread cache reuse (clear at ≥35%, cloudy below); per-turn readings also consider same-model fresh-input growth. Context fill is shown separately.",
  );
  if (compactions.length === 0) {
    console.log(
      "  Compaction savings: unavailable (no compaction with enough measured turns)",
    );
  }
  for (const compaction of compactions) {
    const paidForItself =
      compaction.likelyPaidForItself === null
        ? "payback unavailable"
        : compaction.likelyPaidForItself
          ? "likely paid for itself"
          : "not yet paid for itself";
    console.log(
      `  Compaction ${compaction.turnId}: estimated context ${compaction.beforeTokens?.toLocaleString("en") ?? "unavailable"} → ${compaction.afterTokens?.toLocaleString("en") ?? "unavailable"} · own cost ${compaction.compactionCostTokens?.toLocaleString("en") ?? "unavailable"} · later observed below trend ${compaction.observedSavingsTokens?.toLocaleString("en") ?? "unavailable"} · ${paidForItself} (estimate)`,
    );
  }
}

async function fetchThreadUsageTimeline(
  sdk: BbSdk,
  threadId: string,
): Promise<ThreadTimelineResponse> {
  const latest = await sdk.threads.timeline({ threadId });
  const rows: ThreadTimelineResponse["rows"] = [];
  let page = latest;
  const seenCursors = new Set<string>();
  while (true) {
    rows.push(
      ...page.rows.filter(
        (row) =>
          row.kind === "system" &&
          row.systemKind === "operation" &&
          row.operationKind === "compaction",
      ),
    );
    const cursor = page.timelinePage.olderCursor;
    if (cursor === null) break;
    const cursorKey = `${cursor.anchorSeq}:${cursor.anchorId}`;
    if (seenCursors.has(cursorKey)) {
      throw new Error("Thread timeline repeated an older-page cursor");
    }
    seenCursors.add(cursorKey);
    page = await sdk.threads.timeline({
      beforeAnchorId: cursor.anchorId,
      beforeAnchorSeq: String(cursor.anchorSeq),
      threadId,
    });
  }
  return { ...latest, rows };
}

function printChildSummary(summary: ThreadChildSummaryResult): void {
  if (summary.nonDeletedChildCount === 0) return;
  console.log("");
  console.log(
    `Ran ${summary.nonDeletedChildCount} ${summary.nonDeletedChildCount === 1 ? "agent" : "agents"}:`,
  );
  console.log(
    `  ${summary.working ?? 0} working · ${summary.waiting ?? 0} waiting · ${summary.idle ?? 0} idle · ${summary.failed ?? 0} failed · Σ ${compactTokenCount(summary.totalTokens)}`,
  );
}

export function registerShowCommand(
  parent: Command,
  getUrl: () => string,
): Command {
  const showCommand = parent
    .command("show [id]")
    .aliases(["get", "view", "status"])
    .description("Show thread details and pull request status")
    .option("--self", "Target the current thread (from BB_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .addOption(new Option("--work-status").hideHelp())
    .addOption(new Option("--git-diff").hideHelp())
    .addOption(new Option("--diff-target <type>").hideHelp())
    .addOption(new Option("--diff-sha <sha>").hideHelp())
    .addOption(new Option("--diff-merge-base <branch>").hideHelp())
    .option("--usage", "Show token weather and compaction savings estimates")
    .action(
      action(async (id: string | undefined, opts: ThreadShowCommandOptions) => {
        const threadId = requireThreadIdOrSelf(id, opts);
        const sdk = createCliBbSdk(getUrl());
        const [thread, executionOptions] = await Promise.all([
          sdk.threads.get({ threadId }),
          sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null),
        ]);
        const lastError =
          thread.status === "error"
            ? await fetchLastThreadErrorMessage(sdk, threadId)
            : null;

        const heldMessages =
          thread.queuedMessageCount > 0
            ? await fetchHeldInboxMessages(sdk, threadId).catch(() => [])
            : [];
        const statusPayload: ThreadStatusPayload = {
          ...(thread.status === "error" ? { lastError } : {}),
          thread,
          executionOptions,
          ...(heldMessages.length > 0 ? { heldMessages } : {}),
        };
        const [childSummary, spendSummary, usageTimeline] = await Promise.all([
          sdk.threads.childSummary({ threadId }).catch(() => null),
          sdk.threads.spendSummary({ threadId }).catch(() => null),
          opts.usage
            ? fetchThreadUsageTimeline(sdk, threadId).catch(() => null)
            : null,
        ]);
        let environment: Environment | null | undefined;
        const getEnvironment = async () => {
          if (!thread.environmentId) {
            return null;
          }
          if (environment !== undefined) {
            return environment;
          }
          environment = await sdk.environments.get({
            environmentId: thread.environmentId,
          });
          return environment;
        };
        const deprecatedFlags = usedDeprecatedGitFlags(opts);
        if (deprecatedFlags.length > 0) {
          console.error(
            deprecatedGitFlagsNotice({
              opts,
              usedFlags: deprecatedFlags,
              environmentId: thread.environmentId,
              environmentMergeBaseBranch: resolveEnvironmentMergeBaseBranch(
                await getEnvironment(),
              ),
            }),
          );
        }
        const requireMergeBaseBranch = async (override?: string) => {
          const environment = await getEnvironment();
          const mergeBaseBranch =
            override ?? resolveEnvironmentMergeBaseBranch(environment);
          if (!mergeBaseBranch) {
            throw new Error(
              "Thread environment does not have a merge base branch",
            );
          }
          return mergeBaseBranch;
        };

        let fetchedWorkStatus: FetchedWorkStatus | undefined;
        if (opts.workStatus && thread.environmentId) {
          const mergeBaseBranch = await requireMergeBaseBranch();
          fetchedWorkStatus = await fetchWorkStatus({
            environmentId: thread.environmentId,
            mergeBaseBranch,
            sdk,
          });
        }

        let fetchedGitDiff: FetchedGitDiff | undefined;
        if (opts.gitDiff && thread.environmentId) {
          const diffTarget = (opts.diffTarget ?? "all").trim();
          const query: CliEnvironmentDiffQuery = (() => {
            switch (diffTarget) {
              case "uncommitted":
                return { target: "uncommitted" };
              case "branch_committed":
                return {
                  target: "branch_committed",
                  mergeBaseBranch: opts.diffMergeBase,
                };
              case "all":
                return {
                  target: "all",
                  mergeBaseBranch: opts.diffMergeBase,
                };
              case "commit":
                if (!opts.diffSha) {
                  throw new Error(
                    "--diff-sha is required when --diff-target commit is used",
                  );
                }
                return {
                  target: "commit",
                  sha: opts.diffSha,
                };
              default:
                throw new Error(
                  "Unsupported --diff-target. Use uncommitted, branch_committed, all, or commit.",
                );
            }
          })();
          const target: WorkspaceDiffTarget =
            query.target === "branch_committed" || query.target === "all"
              ? {
                  type: query.target,
                  mergeBaseBranch: await requireMergeBaseBranch(
                    query.mergeBaseBranch,
                  ),
                }
              : query.target === "commit"
                ? { type: "commit", sha: query.sha }
                : { type: "uncommitted" };
          fetchedGitDiff = await fetchGitDiff({
            environmentId: thread.environmentId,
            target,
            sdk,
          });
        }

        const pullRequestRead = thread.environmentId
          ? fetchPullRequest({ environmentId: thread.environmentId, sdk })
          : Promise.resolve(null);
        const workEnvironmentsRead = Promise.all(
          thread.workEnvironmentIds.map(
            async (id): Promise<ThreadShowWorkEnvironment> => ({
              id,
              pullRequest: await fetchPullRequest({ environmentId: id, sdk }),
            }),
          ),
        );
        const pendingTodosRead = fetchThreadPendingTodos({ sdk, threadId });
        const executionRead = sdk.threads
          .executionProfile({ threadId })
          .catch(() => null);
        const nativeTerminalRead = sdk.nativeTerminals
          .get({ threadId })
          .catch(() => null);

        if (opts.json) {
          const [
            environment,
            fetchedPullRequest,
            workEnvironments,
            pendingTodos,
            execution,
            nativeTerminal,
          ] = await Promise.all([
            getEnvironment(),
            pullRequestRead,
            workEnvironmentsRead,
            pendingTodosRead,
            executionRead,
            nativeTerminalRead,
          ]);
          const jsonPayload: ThreadShowJsonPayload = {
            ...statusPayload,
            environment: threadShowEnvironmentJson(
              environment,
              fetchedPullRequest,
            ),
            workEnvironments,
            pendingTodos,
            execution,
            ...(nativeTerminal !== null ? { nativeTerminal } : {}),
            childSummary,
            spendSummary,
            ...(opts.usage ? { usageTimeline } : {}),
          };
          if (fetchedWorkStatus !== undefined) {
            jsonPayload.workStatus = fetchedWorkStatus.available
              ? fetchedWorkStatus.status
              : null;
          }
          if (fetchedGitDiff !== undefined) {
            jsonPayload.gitDiff = fetchedGitDiff.available
              ? fetchedGitDiff.diff
              : null;
          }
          outputJson(opts, jsonPayload);
          return;
        }

        const [
          environmentInfo,
          fetchedPullRequest,
          workEnvironments,
          pendingTodos,
          execution,
          nativeTerminal,
        ] = await Promise.all([
          getEnvironment().then(
            (environment) =>
              environment === null
                ? null
                : fetchEnvironmentInfo({ environment, sdk }),
            () => null,
          ),
          pullRequestRead,
          workEnvironmentsRead,
          pendingTodosRead,
          executionRead,
          nativeTerminalRead,
        ]);

        printThreadStatus(
          statusPayload,
          environmentInfo,
          fetchedPullRequest,
          workEnvironments,
        );
        if (nativeTerminal !== null) {
          printNativeSession(nativeTerminal);
        } else {
          printExecutionProfile(execution);
        }
        if (spendSummary) {
          printSpendSummary(spendSummary);
          if (opts.usage) printTokenWeather(spendSummary, usageTimeline);
        } else {
          console.log("");
          console.log("Token usage: unavailable");
        }
        if (childSummary) printChildSummary(childSummary);

        printPendingTodos(pendingTodos);

        if (fetchedWorkStatus !== undefined) {
          if (fetchedWorkStatus.available) {
            const ws = fetchedWorkStatus.status;
            console.log("");
            console.log("Work status:");
            console.log(`  State:    ${ws.workingTree.state}`);
            if (ws.branch.currentBranch) {
              console.log(`  Branch:   ${ws.branch.currentBranch}`);
            }
            console.log(`  Changed files: ${ws.workingTree.fileCount}`);
            if (ws.workingTree.lineStatsComplete) {
              console.log(`  Insertions:    +${ws.workingTree.insertions}`);
              console.log(`  Deletions:     -${ws.workingTree.deletions}`);
            } else {
              console.log("  Line stats: unavailable for untracked files");
            }
            if (ws.mergeBase) {
              console.log(`  Merge base:   ${ws.mergeBase.mergeBaseBranch}`);
              console.log(
                `  Ahead: ${ws.mergeBase.aheadCount}  Behind: ${ws.mergeBase.behindCount}${ws.mergeBase.squashMergeCheckComplete ? "" : " (squash-merge check incomplete)"}`,
              );
            }
          } else {
            console.log("");
            console.log(`Work status: ${fetchedWorkStatus.message}`);
          }
        }

        if (fetchedGitDiff) {
          console.log("");
          if (fetchedGitDiff.available) {
            const gitDiff = fetchedGitDiff.diff;
            console.log("Git diff:");
            if (gitDiff.files.trim().length > 0) {
              console.log(`  Files:\n${gitDiff.files.trimEnd()}`);
            }
            if (gitDiff.shortstat.trim().length > 0) {
              console.log(`  Summary: ${gitDiff.shortstat.trim()}`);
            }
            if (gitDiff.diff) {
              console.log("");
              console.log(gitDiff.diff);
            }
            if (gitDiff.truncated) {
              console.log("  (diff truncated)");
            }
          } else {
            console.log(`Git diff: ${fetchedGitDiff.message}`);
          }
        }
      }),
    );
  parent
    .command("log [id]")
    .aliases(["messages", "timeline"])
    .description("Show thread event log")
    .option("--self", "Target the current thread (from BB_THREAD_ID)")
    .option(
      "--json",
      "Print machine-readable JSON output (alias for --format json)",
    )
    .option(
      "--format <format>",
      "Output format: json (raw events), minimal (compact timeline), verbose (expanded timeline)",
      "minimal",
    )
    .option(
      "--limit <count>",
      `Maximum entries to print: events for json (oldest first, default ${THREAD_LOG_DEFAULT_EVENT_LIMIT}); user-message turns for minimal/verbose (newest first, default 20, max ${THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX})`,
    )
    .option(
      "--after-seq <seq>",
      "Return events after this sequence number; json format only",
    )
    .option(
      "--all",
      "Print the whole thread by paging through every entry (cannot be combined with --limit)",
    )
    .option(
      "--message <seq>",
      "Print one message: the msg value of a message link or @thread:<id>#msg=<seq> mention",
    )
    .option(
      "--context <count>",
      `With --message, also print up to this many messages before and after it (0-${THREAD_MESSAGE_CONTEXT_LIMIT})`,
    )
    .action(
      action(async (id: string | undefined, opts: ThreadLogCommandOptions) => {
        const threadId = requireThreadIdOrSelf(id, opts);
        const sdk = createCliBbSdk(getUrl());
        const format = resolveThreadTimelineTextFormat(opts);

        if (opts.message !== undefined) {
          await printThreadLogMessage(sdk, { threadId, format, opts });
          return;
        }
        if (opts.context !== undefined) {
          throw new Error("--context requires --message");
        }

        if (opts.all && opts.limit !== undefined) {
          throw new Error("--all cannot be combined with --limit");
        }
        if (format !== "json" && opts.afterSeq !== undefined) {
          throw new Error("--after-seq is only supported with --format json");
        }

        if (format === "json") {
          const events = opts.all
            ? await listAllThreadLogEvents(sdk, threadId, opts.afterSeq)
            : await listThreadLogEventsPage(sdk, {
                threadId,
                limit: parseThreadLogLimit(
                  opts.limit,
                  THREAD_LOG_DEFAULT_EVENT_LIMIT,
                ),
                afterSeq: opts.afterSeq,
              });
          printJsonResult(events.rows);
          if (events.hasMore) {
            const lastSeq = events.rows[events.rows.length - 1]?.seq;
            console.error(
              `Showing the oldest ${events.rows.length} events${
                opts.afterSeq === undefined ? "" : ` after seq ${opts.afterSeq}`
              }; more exist. Use --after-seq ${lastSeq} for the next page or --all for the whole thread.`,
            );
          }
          return;
        }

        const segmentLimit = opts.all
          ? THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX
          : parseThreadLogLimit(opts.limit, null);
        if (
          segmentLimit !== null &&
          segmentLimit > THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX
        ) {
          throw new Error(
            `--limit must be at most ${THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX} for minimal/verbose formats; use --all for the whole thread.`,
          );
        }
        const timelineQuery = {
          threadId,
          ...(format === "verbose"
            ? { includeNestedRows: "true" as const }
            : {}),
          ...(segmentLimit === null
            ? {}
            : { segmentLimit: String(segmentLimit) }),
        };
        const timeline: ThreadTimelineResponse =
          await sdk.threads.timeline(timelineQuery);
        let rows = timeline.rows;
        let page = timeline.timelinePage;
        while (opts.all && page.olderCursor !== null) {
          const older: ThreadTimelineResponse = await sdk.threads.timeline({
            ...timelineQuery,
            beforeAnchorSeq: String(page.olderCursor.anchorSeq),
            beforeAnchorId: page.olderCursor.anchorId,
          });
          rows = prependOlderTimelineRows({
            olderRows: older.rows,
            loadedRows: rows,
          });
          page = older.timelinePage;
        }
        const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
        const text = formatThreadTimelineText(
          [...rows, ...timeline.pendingSteers],
          {
            verbose: format === "verbose",
            color,
          },
        );
        const notice =
          page.olderCursor !== null
            ? `(Showing the newest ${page.returnedSegmentCount} user-message turns; older history omitted. Use --limit <n> (max ${THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX}) or --all to see more.)`
            : null;
        console.log(notice === null ? text : `${text}\n\n${notice}`);
      }),
    );

  parent
    .command("output [id]")
    .description("Get the final output of a thread")
    .option("--self", "Target the current thread (from BB_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (id: string | undefined, opts: ThreadOutputCommandOptions) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const sdk = createCliBbSdk(getUrl());
          const result = await sdk.threads.output({ threadId });
          if (outputJson(opts, result)) return;
          if (result.output) {
            console.log(result.output);
          } else {
            console.log("(no output)");
          }
        },
      ),
    );
  return showCommand;
}

function printThreadStatus(
  payload: ThreadStatusPayload,
  environmentInfo: ThreadEnvironmentInfo | null,
  pullRequest: FetchedPullRequest | null,
  workEnvironments: readonly ThreadShowWorkEnvironment[],
): void {
  const { thread, executionOptions } = payload;
  console.log(`Thread: ${thread.id}`);
  const status =
    thread.hasPendingInteraction || thread.runtime?.nativeSetupWaiting === true
      ? "needs-input"
      : thread.status;
  console.log(
    thread.archivedAt === null
      ? `  Status: ${status}`
      : `  Status: ${status} (archived ${new Date(thread.archivedAt).toLocaleString()})`,
  );
  if (thread.queuedMessageCount > 0) {
    console.log(`  Queued messages: ${thread.queuedMessageCount}`);
  }
  if (payload.heldMessages !== undefined) {
    console.log(`  Held for next turn: ${payload.heldMessages.length}`);
    for (const held of payload.heldMessages) {
      const sender = held.senderThreadId ?? "unknown sender";
      const deliverBy =
        held.deliverBy === null
          ? ""
          : `, delivers by ${new Date(held.deliverBy).toLocaleString()}`;
      console.log(
        `    ${held.id} from ${sender}${deliverBy}: ${held.preview.length > 80 ? `${held.preview.slice(0, 79)}…` : held.preview}`,
      );
    }
  }
  if (payload.lastError != null) {
    console.log(`  Error: ${payload.lastError}`);
  }
  if (thread.failedTurn !== null) {
    console.log(`  ${describeFailedTurn(thread.id, thread.failedTurn)}`);
  }
  if (thread.title) {
    console.log(`  Title: ${thread.title}`);
  }
  console.log(`  Project: ${thread.projectId}`);
  console.log(`  Provider: ${thread.providerId}`);
  if (executionOptions !== null) {
    console.log(`  Model: ${executionOptions.model}`);
    console.log(`  Reasoning level: ${executionOptions.reasoningLevel}`);
  }
  if (thread.parentThreadId) {
    console.log(`  Parent: ${thread.parentThreadId}`);
    console.log(`  Parent notifications: ${thread.parentNotifications}`);
  }
  if (thread.pinnedAt !== null) {
    console.log(`  Pinned: ${new Date(thread.pinnedAt).toLocaleString()}`);
  }
  if (environmentInfo) {
    printEnvironmentInfo(environmentInfo);
    printEnvironmentPullRequest(pullRequest);
  } else if (thread.environmentId) {
    console.log(`  Environment: ${thread.environmentId}`);
    printEnvironmentPullRequest(pullRequest);
  }
  for (const workEnvironment of workEnvironments) {
    console.log(`  Work environment: ${workEnvironment.id}`);
    printEnvironmentPullRequest(workEnvironment.pullRequest);
  }
  console.log(`  Created: ${new Date(thread.createdAt).toLocaleString()}`);
  console.log(`  Updated: ${new Date(thread.updatedAt).toLocaleString()}`);
}

async function fetchLastThreadErrorMessage(
  sdk: BbSdk,
  threadId: string,
): Promise<string | null> {
  let beforeSeq: string | undefined;
  for (;;) {
    const rows = await sdk.threads.events.list({
      threadId,
      limit: String(THREAD_EVENT_LIST_PAGE_SIZE),
      order: "desc",
      types: ["system/error", "turn/completed"],
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    });
    for (const row of rows) {
      if (row.type === "system/error") {
        return row.data.message;
      }
      if (row.type === "turn/completed" && row.data.status === "failed") {
        const message = row.data.error?.message;
        if (message) return message;
      }
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < THREAD_EVENT_LIST_PAGE_SIZE) {
      return null;
    }
    beforeSeq = String(last.seq);
  }
}

function describeFailedTurn(
  threadId: string,
  failedTurn: ThreadFailedTurn,
): string {
  const received = failedTurn.inputAccepted
    ? "the agent received it"
    : "the agent never received it";
  const next = failedTurn.retryQueued
    ? "a retry is queued"
    : `retry with bb thread retry ${threadId}`;
  return `Failed turn: ${failedTurn.turnRequestId} (${received}; ${next})`;
}

function printEnvironmentPullRequest(
  pullRequest: FetchedPullRequest | null,
): void {
  if (!pullRequest) {
    return;
  }

  if (pullRequest.status === "unavailable") {
    console.log("    Pull request: unavailable");
    if (pullRequest.message) {
      console.log(`      ${pullRequest.message}`);
    }
    return;
  }

  if (pullRequest.status === "none") {
    console.log("    Pull request: none");
    return;
  }

  const pr = pullRequest.pullRequest;
  if (!pr) {
    console.log("    Pull request: none");
    return;
  }
  console.log(`    Pull request: #${pr.number} ${pr.state} - ${pr.title}`);
  console.log(`    URL:          ${pr.url}`);
  console.log(`    Branch:       ${pr.headRefName} -> ${pr.baseRefName}`);
  console.log(`    Attention:    ${pr.attention}`);
  console.log(
    `    Checks:       ${pr.checks.state} (${pr.checks.passedCount} passed, ` +
      `${pr.checks.failedCount} failed, ${pr.checks.pendingCount} pending, ` +
      `${pr.checks.totalCount} total)`,
  );
  console.log(
    `    Review:       ${pr.review.state} (${pr.review.reviewRequestCount} requested)`,
  );
  console.log(`    Merge:        ${pr.mergeability.state}`);
}

async function printThreadLogMessage(
  sdk: BbSdk,
  args: {
    threadId: string;
    format: ThreadTimelineTextFormat;
    opts: ThreadLogCommandOptions;
  },
): Promise<void> {
  const { format, opts, threadId } = args;
  if (opts.all || opts.limit !== undefined || opts.afterSeq !== undefined) {
    throw new Error(
      "--message cannot be combined with --limit, --all or --after-seq",
    );
  }
  if (opts.message === undefined || !/^(0|[1-9]\d*)$/u.test(opts.message)) {
    throw new Error("--message must be a non-negative integer.");
  }
  const context = opts.context === undefined ? 0 : Number(opts.context);
  if (
    opts.context !== undefined &&
    (!/^\d+$/u.test(opts.context) || context > THREAD_MESSAGE_CONTEXT_LIMIT)
  ) {
    throw new Error(
      `--context must be an integer from 0 to ${THREAD_MESSAGE_CONTEXT_LIMIT}.`,
    );
  }
  const result = await sdk.threads.message({
    threadId,
    seq: Number(opts.message),
    before: context,
    after: context,
  });
  if (format === "json") {
    printJsonResult(result);
    return;
  }
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  const formatRows = (rows: readonly TimelineConversationRow[]) =>
    formatThreadTimelineText([...rows], {
      verbose: format === "verbose",
      color,
    });
  if (context === 0) {
    console.log(formatRows([result.message]));
    return;
  }
  const sections = [
    ...(result.before.length > 0
      ? [`Before:\n${formatRows(result.before)}`]
      : []),
    `Message ${opts.message}:\n${formatRows([result.message])}`,
    ...(result.after.length > 0 ? [`After:\n${formatRows(result.after)}`] : []),
  ];
  console.log(sections.join("\n\n"));
}

function parseThreadLogLimit<TDefault extends number | null>(
  value: string | undefined,
  defaultLimit: TDefault,
): number | TDefault {
  if (value === undefined) return defaultLimit;
  if (!/^\d+$/u.test(value) || Number(value) < 1) {
    throw new Error("--limit must be a positive integer.");
  }
  return Number(value);
}

interface ThreadLogEventsPage {
  rows: ThreadEventRow[];
  hasMore: boolean;
}

interface ThreadLogEventBatch {
  pageSize: number;
  rows: ThreadEventRow[];
}

async function listThreadLogEventBatch(
  sdk: BbSdk,
  args: {
    threadId: string;
    limit: number;
    afterSeq: string | undefined;
  },
): Promise<ThreadLogEventBatch> {
  let pageSize = args.limit;
  for (;;) {
    try {
      const rows = await sdk.threads.events.list({
        threadId: args.threadId,
        limit: String(pageSize),
        ...(args.afterSeq === undefined ? {} : { afterSeq: args.afterSeq }),
      });
      return { pageSize, rows };
    } catch (error) {
      if (
        !(error instanceof BbHttpError) ||
        error.status !== 413 ||
        error.code !== "event_data_too_large" ||
        pageSize === 1
      ) {
        throw error;
      }
      pageSize = Math.max(1, Math.ceil(pageSize / 2));
    }
  }
}

function growThreadLogEventPageSize(pageSize: number): number {
  return Math.min(THREAD_EVENT_LIST_PAGE_SIZE, pageSize * 2);
}

async function listThreadLogEventsPage(
  sdk: BbSdk,
  args: { threadId: string; limit: number; afterSeq: string | undefined },
): Promise<ThreadLogEventsPage> {
  const requestedRows = args.limit + 1;
  const rows: ThreadEventRow[] = [];
  let cursor = args.afterSeq;
  let pageSize = THREAD_EVENT_LIST_PAGE_SIZE;
  while (rows.length < requestedRows) {
    const requestedPageSize = Math.min(pageSize, requestedRows - rows.length);
    const page = await listThreadLogEventBatch(sdk, {
      threadId: args.threadId,
      limit: requestedPageSize,
      afterSeq: cursor,
    });
    rows.push(...page.rows);
    const last = page.rows.at(-1);
    if (!last || page.rows.length < page.pageSize) {
      break;
    }
    cursor = String(last.seq);
    pageSize = growThreadLogEventPageSize(page.pageSize);
  }
  const hasMore = rows.length > args.limit;
  return { rows: hasMore ? rows.slice(0, args.limit) : rows, hasMore };
}

async function listAllThreadLogEvents(
  sdk: BbSdk,
  threadId: string,
  afterSeq: string | undefined,
): Promise<ThreadLogEventsPage> {
  const rows: ThreadEventRow[] = [];
  let cursor = afterSeq;
  let pageSize = THREAD_EVENT_LIST_PAGE_SIZE;
  for (;;) {
    const page = await listThreadLogEventBatch(sdk, {
      threadId,
      limit: pageSize,
      afterSeq: cursor,
    });
    rows.push(...page.rows);
    const last = page.rows.at(-1);
    if (last === undefined || page.rows.length < page.pageSize) {
      return { rows, hasMore: false };
    }
    cursor = String(last.seq);
    pageSize = growThreadLogEventPageSize(page.pageSize);
  }
}

function resolveThreadTimelineTextFormat(
  opts: ThreadLogCommandOptions,
): ThreadTimelineTextFormat {
  if (opts.json) {
    return "json";
  }
  const normalized = (opts.format ?? "minimal").trim().toLowerCase();
  if (normalized === "json") {
    return "json";
  }
  if (normalized === "verbose") {
    return "verbose";
  }
  return "minimal";
}
