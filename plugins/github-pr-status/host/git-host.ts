import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import {
  experimental_runVcsProcess as runVcsProcess,
  experimental_sanitizeInheritedChildProcessEnv as sanitizeInheritedChildProcessEnv,
  experimental_spawnPortableOutputProcess as spawnPortableOutputProcess,
  type ExperimentalVcsProcessPriority,
} from "@get-bb/plugin-sdk/host";
import {
  runGit,
  type GitCommandResult,
} from "bb-environment-provider-host/git";
import {
  gitHubPullRequestViewSchema,
  type GitHubPullRequestCheck,
  type GitHubPullRequestMergeStateStatus,
  type GitHubPullRequestMergeable,
  type GitHubPullRequestReviewDecision,
  type GitHubPullRequestView,
  type HostPullRequestAction,
  type HostPullRequestLookup,
} from "../contract.js";

const GH_PR_VIEW_TIMEOUT_MS = 10_000;
const GIT_UPSTREAM_LOOKUP_TIMEOUT_MS = 10_000;

const GH_PR_VIEW_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const GH_PR_ACTION_TIMEOUT_MS = 60_000;
const GH_PR_ACTION_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

interface GetPullRequestForCurrentBranchArgs {
  cwd: string;
  localBranch: string;
  refresh: boolean;
}

interface RunPullRequestActionArgs {
  cwd: string;
  url: string;
  action: HostPullRequestAction;
}

type GitHubPullRequestCheckStatus = GitHubPullRequestCheck["status"];
type GitHubPullRequestCheckConclusion = NonNullable<
  GitHubPullRequestCheck["conclusion"]
>;

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as JsonObject;
}

function getString(object: JsonObject, key: string): string | null {
  const value = object[key];
  return typeof value === "string" ? value : null;
}

function getNumber(object: JsonObject, key: string): number | null {
  const value = object[key];
  return typeof value === "number" ? value : null;
}

function getBoolean(object: JsonObject, key: string): boolean | null {
  const value = object[key];
  return typeof value === "boolean" ? value : null;
}

function normalizeUppercase(value: unknown): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().toUpperCase()
    : null;
}

function normalizeReviewDecision(
  value: unknown,
): GitHubPullRequestReviewDecision | null {
  switch (normalizeUppercase(value)) {
    case "APPROVED":
      return "APPROVED";
    case "CHANGES_REQUESTED":
      return "CHANGES_REQUESTED";
    case "REVIEW_REQUIRED":
      return "REVIEW_REQUIRED";
    default:
      return null;
  }
}

function normalizeMergeStateStatus(
  value: unknown,
): GitHubPullRequestMergeStateStatus | null {
  switch (normalizeUppercase(value)) {
    case "BEHIND":
      return "BEHIND";
    case "BLOCKED":
      return "BLOCKED";
    case "CLEAN":
      return "CLEAN";
    case "DIRTY":
      return "DIRTY";
    case "DRAFT":
      return "DRAFT";
    case "HAS_HOOKS":
      return "HAS_HOOKS";
    case "UNKNOWN":
      return "UNKNOWN";
    case "UNSTABLE":
      return "UNSTABLE";
    default:
      return null;
  }
}

function normalizeMergeable(value: unknown): GitHubPullRequestMergeable | null {
  switch (normalizeUppercase(value)) {
    case "CONFLICTING":
      return "CONFLICTING";
    case "MERGEABLE":
      return "MERGEABLE";
    case "UNKNOWN":
      return "UNKNOWN";
    default:
      return null;
  }
}

function normalizeCheckStatus(value: unknown): GitHubPullRequestCheckStatus {
  switch (normalizeUppercase(value)) {
    case "QUEUED":
    case "REQUESTED":
    case "WAITING":
      return "queued";
    case "EXPECTED":
    case "IN_PROGRESS":
    case "PENDING":
      return "in_progress";
    case "COMPLETED":
    case "SUCCESS":
    case "FAILURE":
    case "ERROR":
    case "CANCELLED":
    case "SKIPPED":
    case "NEUTRAL":
      return "completed";
    default:
      return "unknown";
  }
}

function normalizeCheckConclusion(
  value: unknown,
): GitHubPullRequestCheckConclusion | null {
  switch (normalizeUppercase(value)) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "CANCELLED":
      return "cancelled";
    case "SKIPPED":
      return "skipped";
    case "NEUTRAL":
      return "neutral";
    case "TIMED_OUT":
      return "timed_out";
    case "ACTION_REQUIRED":
      return "action_required";
    case "STARTUP_FAILURE":
      return "startup_failure";
    case "STALE":
      return "stale";
    case "UNKNOWN":
      return "unknown";
    default:
      return null;
  }
}

function getNullableUrl(object: JsonObject, key: string): string | null {
  const value = object[key];
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  try {
    return new URL(value).toString();
  } catch {
    return null;
  }
}

function getNullableDateTime(object: JsonObject, key: string): string | null {
  const value = getString(object, key);
  if (!value || Number.isNaN(Date.parse(value))) {
    return null;
  }
  return value;
}

function normalizeCheckName(object: JsonObject): string {
  const explicitName = getString(object, "name");
  if (explicitName && explicitName.trim()) return explicitName.trim();
  const context = getString(object, "context");
  if (context && context.trim()) return context.trim();
  return "Unnamed check";
}

interface CheckWorkflowRun {
  workflow: string;
  runNumber: number;
}

const checkWorkflowRuns = new WeakMap<
  GitHubPullRequestCheck,
  CheckWorkflowRun
>();

function normalizeCheckWorkflowRun(
  object: JsonObject,
): CheckWorkflowRun | null {
  const run = asObject(asObject(object.checkSuite)?.workflowRun);
  if (run === null) return null;
  const workflowId = getNumber(asObject(run.workflow) ?? {}, "databaseId");
  const event = getString(run, "event");
  const runNumber = getNumber(run, "runNumber");
  if (workflowId === null || event === null || runNumber === null) return null;
  return { workflow: `${workflowId}:${event}`, runNumber };
}

function dropSupersededWorkflowRuns(
  checks: GitHubPullRequestCheck[],
): GitHubPullRequestCheck[] {
  const latestRuns = new Map<string, number>();
  for (const check of checks) {
    const run = checkWorkflowRuns.get(check);
    if (run === undefined) continue;
    latestRuns.set(
      run.workflow,
      Math.max(latestRuns.get(run.workflow) ?? 0, run.runNumber),
    );
  }
  return checks.filter((check) => {
    const run = checkWorkflowRuns.get(check);
    return run === undefined || run.runNumber === latestRuns.get(run.workflow);
  });
}

function normalizeChecks(value: unknown): GitHubPullRequestCheck[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const checks: GitHubPullRequestCheck[] = [];
  for (const item of value) {
    const object = asObject(item);
    if (!object) continue;
    const status = normalizeCheckStatus(object.status ?? object.state);
    const conclusion =
      normalizeCheckConclusion(object.conclusion) ??
      normalizeCheckConclusion(object.state);
    checks.push({
      name: normalizeCheckName(object),
      status,
      conclusion,
      url:
        getNullableUrl(object, "detailsUrl") ??
        getNullableUrl(object, "targetUrl"),
      startedAt:
        getNullableDateTime(object, "startedAt") ??
        getNullableDateTime(object, "createdAt"),
    });
  }
  return checks;
}

function normalizeGitHubPullRequestView(
  json: unknown,
): GitHubPullRequestView | null {
  const object = asObject(json);
  if (!object) {
    return null;
  }
  const candidate = {
    number: getNumber(object, "number"),
    title: getString(object, "title"),
    state: normalizeUppercase(object.state),
    url: getString(object, "url"),
    isDraft: getBoolean(object, "isDraft"),
    autoMerge: asObject(object.autoMergeRequest) !== null,
    inMergeQueue: null,
    baseRefName: getString(object, "baseRefName"),
    headRefName: getString(object, "headRefName"),
    headRefOid: getString(object, "headRefOid"),
    updatedAt: getString(object, "updatedAt"),
    checks: normalizeChecks(object.statusCheckRollup),
    reviewDecision: normalizeReviewDecision(object.reviewDecision),
    reviewRequestCount:
      getNumber(asObject(object.reviewRequests) ?? {}, "totalCount") ?? 0,
    mergeStateStatus: normalizeMergeStateStatus(object.mergeStateStatus),
    mergeable: normalizeMergeable(object.mergeable),
  };
  const parsed = gitHubPullRequestViewSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function getMergeMethodFlag(
  method: Extract<HostPullRequestAction, { operation: "merge" }>["method"],
): string {
  switch (method) {
    case "merge":
      return "--merge";
    case "squash":
      return "--squash";
    case "rebase":
      return "--rebase";
  }
}

const UNSAFE_SELECTOR_PATTERN = /^-|[\s\u0000-\u001f\u007f]/u;
const COMMIT_OID_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;

function buildPullRequestActionArgs(
  action: HostPullRequestAction,
  repository: string,
  pullRequest: { number: number },
  mergeHeadOid: string | null,
): string[] | null {
  const target = ["--repo", repository, "--", String(pullRequest.number)];
  switch (action.operation) {
    case "ready":
      return ["pr", "ready", ...target];
    case "draft":
      return ["pr", "ready", "--undo", ...target];
    case "merge":
      return mergeHeadOid === null
        ? null
        : [
            "pr",
            "merge",
            getMergeMethodFlag(action.method),
            "--match-head-commit",
            mergeHeadOid,
            ...target,
          ];
  }
}

class GhCommandError extends Error {
  constructor(
    readonly reason: "missing" | "timeout" | "failed",
    readonly stdout: string,
    readonly stderr: string,
    message: string,
  ) {
    super(message);
    this.name = "GhCommandError";
  }
}

function ghFailureDetail(error: unknown): string {
  if (error instanceof GhCommandError) {
    return error.stderr.trim() || error.stdout.trim() || error.message;
  }
  return error instanceof Error ? error.message : "";
}

function describeGhActionFailure(args: string[], error: unknown): string {
  if (error instanceof GhCommandError && error.reason === "missing") {
    return "GitHub CLI is not available";
  }
  const detail = ghFailureDetail(error);
  return detail
    ? `gh ${args.join(" ")} failed: ${detail}`
    : `gh ${args.join(" ")} failed`;
}

function runGhAdmitted(
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    maxBuffer: number;
    env: NodeJS.ProcessEnv;
  },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    const child = spawnPortableOutputProcess({
      command: "gh",
      args,
      cwd: options.cwd,
      env: options.env,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.maxBuffer) {
        overflowed = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    };
    const finish = (run: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run();
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(() =>
        reject(
          new GhCommandError(
            error.code === "ENOENT" ? "missing" : "failed",
            "",
            "",
            error.message,
          ),
        ),
      );
    });
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      finish(() => {
        if (timedOut) {
          reject(new GhCommandError("timeout", out, err, "timed out"));
        } else if (overflowed) {
          reject(
            new GhCommandError(
              "failed",
              "",
              "",
              `produced more than ${options.maxBuffer} bytes of output`,
            ),
          );
        } else if (code === 0) {
          resolve({ stdout: out });
        } else {
          reject(
            new GhCommandError("failed", out, err, `exited with code ${code}`),
          );
        }
      });
    });
  });
}

const GITHUB_TOKEN_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN"] as const;
const ENTERPRISE_TOKEN_VARIABLES = [
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const;

const CREDENTIAL_VARIABLE_PATTERN =
  /^(?:gh_repo|gh_token|github_token|gh_enterprise_token|github_enterprise_token)$/iu;

function credentialEnvironment(
  host: string,
  inherited: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env))
    if (CREDENTIAL_VARIABLE_PATTERN.test(key)) delete env[key];
  const names =
    host === "github.com" || host.endsWith(".ghe.com")
      ? GITHUB_TOKEN_VARIABLES
      : inherited.GH_HOST?.toLowerCase() === host
        ? ENTERPRISE_TOKEN_VARIABLES
        : [];
  const selected = names.find((name) => inherited[name]);
  if (selected !== undefined) env[selected] = inherited[selected];
  return env;
}

class AdmittedGitHubHost {
  readonly #env: NodeJS.ProcessEnv;

  private constructor(
    readonly host: string,
    env: NodeJS.ProcessEnv,
  ) {
    this.#env = env;
  }

  get env(): NodeJS.ProcessEnv {
    return { ...this.#env };
  }

  static async admit(
    host: string,
    cwd: string,
  ): Promise<AdmittedGitHubHost | null> {
    const normalizedHost = host.toLowerCase();
    const inherited = sanitizeInheritedChildProcessEnv({ env: process.env });
    if (githubConfigDirectory(inherited) === null) return null;
    if (!(await isConfiguredGitHubHost(normalizedHost, inherited))) return null;
    return new AdmittedGitHubHost(
      normalizedHost,
      credentialEnvironment(normalizedHost, inherited),
    );
  }
}

function runGh(
  args: string[],
  host: AdmittedGitHubHost,
  options: {
    cwd: string;
    priority: ExperimentalVcsProcessPriority;
    timeoutMs: number;
    maxBuffer: number;
  },
): Promise<{ stdout: string }> {
  const env = host.env;
  return runVcsProcess(
    "gh",
    args,
    () => runGhAdmitted(args, { ...options, env }),
    {
      priority: options.priority,
    },
  );
}

function parsePullRequestViewUrl(stdout: string): string | null {
  try {
    const url = getString(asObject(JSON.parse(stdout)) ?? {}, "url");
    return url === null ? null : new URL(url).toString();
  } catch {
    return null;
  }
}

type PullRequestTargetLookup =
  | { outcome: "current-branch" }
  | { outcome: "upstream-branch"; selector: string }
  | { outcome: "pull-request-ref"; url: string }
  | Extract<HostPullRequestLookup, { outcome: "unavailable" }>;

interface GitRemoteRepository {
  host: string;
  owner: string;
  repository: string;
}

function ghCommandUnavailable(
  ghArgs: string[],
  error: unknown,
): Extract<HostPullRequestLookup, { outcome: "unavailable" }> {
  if (error instanceof GhCommandError && error.reason === "missing") {
    return { outcome: "unavailable", message: "GitHub CLI is not available" };
  }
  if (error instanceof GhCommandError && error.reason === "timeout") {
    return {
      outcome: "unavailable",
      message: `gh ${ghArgs.slice(0, 2).join(" ")} timed out after ${GH_PR_VIEW_TIMEOUT_MS}ms`,
    };
  }
  const detail = ghFailureDetail(error);
  const command = `gh ${ghArgs.slice(0, 2).join(" ")}`;
  return {
    outcome: "unavailable",
    message: detail ? `${command} failed: ${detail}` : `${command} failed`,
  };
}

function gitUpstreamLookupUnavailable(
  message: string,
  detail: string,
): Extract<HostPullRequestLookup, { outcome: "unavailable" }> {
  return {
    outcome: "unavailable",
    message: detail ? `${message}: ${detail}` : message,
  };
}

function escapeGitConfigRegexp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

function parseNullTerminatedGitConfig(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    const separator = record.indexOf("\n");
    if (separator <= 0) continue;
    const key = record.slice(0, separator);
    if (!values.has(key)) {
      values.set(key, record.slice(separator + 1));
    }
  }
  return values;
}

function configDirectorySource(env: NodeJS.ProcessEnv): {
  variable: string;
  directory: string;
} {
  const appData = env.APPDATA ?? env.AppData;
  if (env.GH_CONFIG_DIR)
    return { variable: "GH_CONFIG_DIR", directory: env.GH_CONFIG_DIR };
  if (env.XDG_CONFIG_HOME)
    return {
      variable: "XDG_CONFIG_HOME",
      directory: join(env.XDG_CONFIG_HOME, "gh"),
    };
  if (process.platform === "win32" && appData)
    return { variable: "APPDATA", directory: join(appData, "GitHub CLI") };
  return {
    variable: "HOME",
    directory: join(env.HOME ?? homedir(), ".config", "gh"),
  };
}

function githubConfigDirectory(env: NodeJS.ProcessEnv): string | null {
  const { directory } = configDirectorySource(env);
  return isAbsolute(directory) ? directory : null;
}

function admissionRefusal(host: string): string {
  const { variable, directory } = configDirectorySource(
    sanitizeInheritedChildProcessEnv({ env: process.env }),
  );
  return isAbsolute(directory)
    ? unconfiguredHostMessage(host)
    : `${variable} must be an absolute path; refusing to run gh with a relative GitHub CLI config directory`;
}

function configuredHosts(hostsYml: string): Set<string> {
  const hosts = new Set<string>();
  for (const line of hostsYml.split(/\r?\n/u)) {
    const match = /^([^\s#:][^:]*(?::\d{1,5})?):(?:\s*(?:#.*)?)$/u.exec(line);
    const host = match?.[1]?.replace(/^['"]|['"]$/gu, "").toLowerCase();
    if (host) hosts.add(host);
  }
  return hosts;
}

async function isConfiguredGitHubHost(
  host: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const normalizedHost = host.toLowerCase();
  if (
    normalizedHost === "github.com" ||
    env.GH_HOST?.toLowerCase() === normalizedHost
  )
    return true;
  const directory = githubConfigDirectory(env);
  if (directory === null) return false;
  const profile = await readFile(join(directory, "hosts.yml"), "utf8").catch(
    () => "",
  );
  return configuredHosts(profile).has(normalizedHost);
}

const GIT_REMOTE_OWNER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/u;
const GIT_REMOTE_REPOSITORY_PATTERN = /^[a-zA-Z0-9._-]+$/u;

function parseGitRemoteRepository(
  remoteUrl: string,
): GitRemoteRepository | null {
  const trimmed = remoteUrl.trim();
  let host: string;
  let repositoryPath: string;

  if (trimmed.includes("://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (!["git:", "http:", "https:", "ssh:"].includes(url.protocol)) {
      return null;
    }
    host =
      url.protocol === "ssh:" || url.protocol === "git:"
        ? url.hostname
        : url.host;
    repositoryPath = url.pathname;
  } else {
    const scpStyle = /^(?:[^@/:\s]+@)?([^/:\s]+):(.+)$/u.exec(trimmed);
    if (!scpStyle?.[1] || !scpStyle[2]) {
      return null;
    }
    host = scpStyle[1];
    repositoryPath = scpStyle[2];
  }

  const pathSegments = repositoryPath
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/u, "")
    .split("/");
  const owner = pathSegments[0] ?? "";
  const repository = pathSegments[1] ?? "";
  if (
    !host ||
    pathSegments.length !== 2 ||
    !GIT_REMOTE_OWNER_PATTERN.test(owner) ||
    !GIT_REMOTE_REPOSITORY_PATTERN.test(repository) ||
    repository === "." ||
    repository === ".."
  ) {
    return null;
  }
  return { host: host.toLowerCase(), owner, repository };
}

type BranchConfigRead =
  | { outcome: "read"; config: Map<string, string> }
  | Extract<HostPullRequestLookup, { outcome: "unavailable" }>;

async function readBranchConfig(
  args: Pick<GetPullRequestForCurrentBranchArgs, "cwd" | "localBranch">,
): Promise<BranchConfigRead> {
  const escapedBranch = escapeGitConfigRegexp(args.localBranch);
  let configResult: GitCommandResult;
  try {
    configResult = await runGit(
      [
        "config",
        "--null",
        "--get-regexp",
        `^(branch\\.${escapedBranch}\\.(remote|merge|pushremote)|remote\\.pushdefault|remote\\..*\\.(url|gh-resolved))$`,
      ],
      {
        cwd: args.cwd,
        allowFailure: true,
        timeoutMs: GIT_UPSTREAM_LOOKUP_TIMEOUT_MS,
      },
    );
  } catch (error) {
    return gitUpstreamLookupUnavailable(
      "Could not inspect the current branch's configured upstream",
      error instanceof Error ? error.message : "",
    );
  }
  if (configResult.exitCode !== 0 && configResult.exitCode !== 1) {
    return gitUpstreamLookupUnavailable(
      "Could not inspect the current branch's configured upstream",
      configResult.stderr.trim(),
    );
  }
  return {
    outcome: "read",
    config: parseNullTerminatedGitConfig(configResult.stdout),
  };
}

function getPullRequestTarget(
  localBranch: string,
  config: Map<string, string>,
): PullRequestTargetLookup {
  const branchConfigPrefix = `branch.${localBranch}`;
  const remote = config.get(`${branchConfigPrefix}.remote`) ?? "";
  const remoteRef = config.get(`${branchConfigPrefix}.merge`) ?? "";
  const remoteBranchPrefix = "refs/heads/";
  const pullRequestNumber = /^refs\/pull\/([1-9]\d*)\/head$/u.exec(
    remoteRef,
  )?.[1];
  if (remote && remote !== "." && pullRequestNumber !== undefined) {
    const repository = parseGitRemoteRepository(
      config.get(`remote.${remote}.url`) ?? remote,
    );
    if (!repository) {
      return gitUpstreamLookupUnavailable(
        "Could not safely resolve the configured upstream repository",
        "the pull request upstream must use a supported GitHub remote URL",
      );
    }
    return {
      outcome: "pull-request-ref",
      url: `https://${repository.host}/${repository.owner}/${repository.repository}/pull/${pullRequestNumber}`,
    };
  }
  if (!remote || remote === "." || !remoteRef.startsWith(remoteBranchPrefix)) {
    return { outcome: "current-branch" };
  }

  const upstreamBranch = remoteRef.slice(remoteBranchPrefix.length);
  if (!upstreamBranch || upstreamBranch === localBranch) {
    return { outcome: "current-branch" };
  }

  if (remote === "origin") {
    return { outcome: "current-branch" };
  }

  const originRepository = parseGitRemoteRepository(
    config.get("remote.origin.url") ?? "",
  );
  const upstreamRepository = parseGitRemoteRepository(
    config.get(`remote.${remote}.url`) ?? "",
  );
  if (!originRepository || !upstreamRepository) {
    return gitUpstreamLookupUnavailable(
      "Could not safely resolve the configured upstream repository",
      "origin and upstream must use supported GitHub remote URLs",
    );
  }
  if (originRepository.host !== upstreamRepository.host) {
    return {
      outcome: "unavailable",
      message:
        "Configured upstream remote host does not match the origin GitHub host",
    };
  }

  if (
    originRepository.owner.toLowerCase() ===
    upstreamRepository.owner.toLowerCase()
  ) {
    return { outcome: "current-branch" };
  }

  return {
    outcome: "upstream-branch",
    selector: `${upstreamRepository.owner}:${upstreamBranch}`,
  };
}

const GH_REMOTE_PRIORITY: Readonly<Record<string, number>> = {
  upstream: 3,
  github: 2,
  origin: 1,
};

function parseGhRepoOverride(value: string): GitRemoteRepository | null {
  const segments = value.trim().split("/");
  if (segments.length === 2)
    return parseGitRemoteRepository(`https://github.com/${segments.join("/")}`);
  if (segments.length === 3)
    return parseGitRemoteRepository(`https://${segments.join("/")}`);
  return null;
}

function unambiguousTopRemote(
  remotes: readonly { name: string; repository: GitRemoteRepository }[],
): GitRemoteRepository | null {
  const priority = (remote: { name: string }) =>
    GH_REMOTE_PRIORITY[remote.name] ?? 0;
  const top = Math.max(...remotes.map(priority));
  const candidates = new Map<string, GitRemoteRepository>();
  for (const remote of remotes)
    if (priority(remote) === top)
      candidates.set(
        [
          remote.repository.host,
          remote.repository.owner,
          remote.repository.repository,
        ]
          .join("/")
          .toLowerCase(),
        remote.repository,
      );
  return candidates.size === 1 ? [...candidates.values()][0]! : null;
}

function resolveBranchReadTarget(
  localBranch: string,
  config: Map<string, string>,
  target: Extract<
    PullRequestTargetLookup,
    { outcome: "current-branch" | "upstream-branch" }
  >,
): Extract<ReadTarget, { kind: "branch" }> | null {
  const branchKey = `branch.${localBranch}`;
  const remotes: {
    name: string;
    repository: GitRemoteRepository;
    resolved: string | null;
  }[] = [];
  for (const [key, value] of config) {
    if (!key.startsWith("remote.") || !key.endsWith(".url")) continue;
    const name = key.slice("remote.".length, -".url".length);
    const repository = parseGitRemoteRepository(value);
    if (repository === null) continue;
    remotes.push({
      name,
      repository,
      resolved: config.get(`remote.${name}.gh-resolved`) ?? null,
    });
  }
  const resolvedRemotes = remotes.filter((remote) => remote.resolved !== null);
  const resolved = resolvedRemotes[0];
  const base = process.env.GH_REPO
    ? parseGhRepoOverride(process.env.GH_REPO)
    : resolvedRemotes.length > 1
      ? null
      : resolved !== undefined && resolved.resolved !== "base"
        ? parseGitRemoteRepository(
            `https://${resolved.repository.host}/${resolved.resolved}`,
          )
        : (resolved?.repository ?? unambiguousTopRemote(remotes));
  if (base === null) return null;
  const sameOwner = (owner: string) =>
    owner.toLowerCase() === base.owner.toLowerCase();
  if (target.outcome === "upstream-branch") {
    const separator = target.selector.indexOf(":");
    const owner = target.selector.slice(0, separator);
    return {
      kind: "branch",
      host: base.host,
      owner: base.owner,
      repository: base.repository,
      branch: target.selector.slice(separator + 1),
      headOwner: sameOwner(owner) ? null : owner,
    };
  }
  const pushRemote =
    config.get(`${branchKey}.pushremote`) ??
    config.get("remote.pushdefault") ??
    config.get(`${branchKey}.remote`) ??
    "";
  const pushRepository =
    remotes.find((remote) => remote.name === pushRemote)?.repository ??
    parseGitRemoteRepository(pushRemote);
  return {
    kind: "branch",
    host: base.host,
    owner: base.owner,
    repository: base.repository,
    branch: localBranch,
    headOwner:
      pushRepository === null || sameOwner(pushRepository.owner)
        ? null
        : pushRepository.owner,
  };
}

const UNRESOLVED_REPOSITORY_MESSAGE =
  "Could not resolve a single GitHub repository for this branch";

function unconfiguredHostMessage(host: string): string {
  return `GitHub host ${host} is not configured in GitHub CLI`;
}

export async function prepareCurrentBranchRead(
  args: GetPullRequestForCurrentBranchArgs,
): Promise<PreparedRead> {
  const branchConfig = await readBranchConfig(args);
  if (branchConfig.outcome === "unavailable")
    return preparedResult(branchConfig);
  const target = getPullRequestTarget(args.localBranch, branchConfig.config);
  if (target.outcome === "unavailable") return preparedResult(target);
  if (target.outcome === "pull-request-ref")
    return prepareUrlRead(target.url, args.cwd);
  const branchTarget = resolveBranchReadTarget(
    args.localBranch,
    branchConfig.config,
    target,
  );
  if (branchTarget === null)
    return preparedResult({
      outcome: "unavailable",
      message: UNRESOLVED_REPOSITORY_MESSAGE,
    });
  return prepareRead(branchTarget, args.cwd, args.refresh);
}

export async function getPullRequestForCurrentBranch(
  args: GetPullRequestForCurrentBranchArgs,
): Promise<HostPullRequestLookup> {
  return startRead(await prepareCurrentBranchRead(args));
}

async function runCheckedPullRequestAction(
  args: RunPullRequestActionArgs,
  readLookup: () => Promise<HostPullRequestLookup>,
  actionTarget?: { host: string; owner: string; repository: string },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const url = new URL(args.url);
  const [owner, repository, segment, number] = url.pathname
    .split("/")
    .filter(Boolean);
  if (
    !owner ||
    !repository ||
    segment !== "pull" ||
    !/^\d+$/.test(number ?? "")
  )
    return { ok: false, message: "Invalid pull request URL" };
  const branchTarget = actionTarget ?? { host: url.host, owner, repository };
  const host = await AdmittedGitHubHost.admit(branchTarget.host, args.cwd);
  if (host === null)
    return { ok: false, message: admissionRefusal(branchTarget.host) };
  const verb = args.action.operation === "merge" ? "merge" : "update";
  const displayedIdentity: Array<[string, string | number | null]> = [
    ["host", args.action.expectedHost],
    ["owner/repo", args.action.expectedRepository],
    ["number", args.action.expectedNumber],
    ["base ref", args.action.expectedBaseRef],
  ];
  for (const [field, value] of displayedIdentity) {
    if (value === undefined || value === null || value === "") {
      return {
        ok: false,
        message: `Missing displayed pull request ${field}; refusing to ${verb}`,
      };
    }
  }
  const lookup = await readLookup();
  if (lookup.outcome === "unavailable") {
    return { ok: false, message: lookup.message };
  }
  if (lookup.outcome === "none") {
    return { ok: false, message: "No pull request found for this branch" };
  }
  let mergeHeadOid: string | null = null;
  {
    const mismatchedIdentity =
      args.action.expectedHost?.toLowerCase() !==
      branchTarget.host.toLowerCase()
        ? "host"
        : args.action.expectedRepository?.toLowerCase() !==
            `${branchTarget.owner}/${branchTarget.repository}`.toLowerCase()
          ? "owner/repo"
          : args.action.expectedNumber !== lookup.pullRequest.number
            ? "number"
            : args.action.expectedBaseRef !== lookup.pullRequest.baseRefName
              ? "base ref"
              : null;
    if (mismatchedIdentity) {
      return {
        ok: false,
        message: `Pull request ${mismatchedIdentity} changed since it was shown; refusing to ${verb}`,
      };
    }
    const readOid = lookup.pullRequest.headRefOid;
    if (
      args.action.expectedHeadOid === null ||
      readOid === null ||
      args.action.expectedHeadOid.toLowerCase() !== readOid.toLowerCase()
    ) {
      return {
        ok: false,
        message:
          "The pull request changed since it was shown. Refresh it and try again",
      };
    }
    if (!COMMIT_OID_PATTERN.test(readOid)) {
      return {
        ok: false,
        message: `Pull request head commit is not a valid commit id; refusing to ${verb}`,
      };
    }
    mergeHeadOid = args.action.operation === "merge" ? readOid : null;
  }
  const ghArgs = buildPullRequestActionArgs(
    args.action,
    `${branchTarget.host}/${branchTarget.owner}/${branchTarget.repository}`,
    lookup.pullRequest,
    mergeHeadOid,
  );
  if (ghArgs === null) {
    return {
      ok: false,
      message: "Pull request head commit is unknown; refusing to merge",
    };
  }
  try {
    await runGh(ghArgs, host, {
      priority: "interactive",
      cwd: args.cwd,
      timeoutMs: GH_PR_ACTION_TIMEOUT_MS,
      maxBuffer: GH_PR_ACTION_MAX_BUFFER_BYTES,
    });
  } catch (error) {
    return { ok: false, message: describeGhActionFailure(ghArgs, error) };
  }
  return { ok: true };
}

export async function runPullRequestAction(
  args: RunPullRequestActionArgs,
): Promise<{ ok: true } | { ok: false; message: string }> {
  return runCheckedPullRequestAction(args, () =>
    getPullRequestByUrl(args.url, args.cwd),
  );
}

export async function runPullRequestActionForCurrentBranch(args: {
  cwd: string;
  localBranch: string;
  action: HostPullRequestAction;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const branchConfig = await readBranchConfig(args);
  if (branchConfig.outcome === "unavailable")
    return { ok: false, message: branchConfig.message };
  const target = getPullRequestTarget(args.localBranch, branchConfig.config);
  if (target.outcome === "unavailable")
    return { ok: false, message: target.message };
  if (target.outcome === "pull-request-ref")
    return runPullRequestAction({
      cwd: args.cwd,
      url: target.url,
      action: args.action,
    });
  const branchTarget = resolveBranchReadTarget(
    args.localBranch,
    branchConfig.config,
    target,
  );
  if (branchTarget === null)
    return { ok: false, message: UNRESOLVED_REPOSITORY_MESSAGE };
  const selector =
    branchTarget.headOwner === null
      ? branchTarget.branch
      : `${branchTarget.headOwner}:${branchTarget.branch}`;
  if (
    [branchTarget.branch, branchTarget.headOwner ?? "", selector].some((part) =>
      UNSAFE_SELECTOR_PATTERN.test(part),
    )
  )
    return {
      ok: false,
      message: "Refusing a pull request branch that gh could read as an option",
    };
  return runCheckedPullRequestAction(
    {
      cwd: args.cwd,
      url: `https://${branchTarget.host}/${branchTarget.owner}/${branchTarget.repository}/pull/${args.action.expectedNumber ?? 0}`,
      action: args.action,
    },
    async () => startRead(await prepareRead(branchTarget, args.cwd, true)),
    branchTarget,
  );
}

type ReadTarget =
  | { kind: "url"; host: string; url: string; cursor: string | null }
  | {
      kind: "branch";
      host: string;
      owner: string;
      repository: string;
      branch: string;
      headOwner: string | null;
    };
type QueuedRead = {
  target: ReadTarget;
  cwd: string;
  host: AdmittedGitHubHost;
  resolve(result: HostPullRequestLookup): void;
};
export type PreparedRead =
  | {
      kind: "batched";
      target: ReadTarget;
      cwd: string;
      host: AdmittedGitHubHost;
      group: string;
      refresh: boolean;
    }
  | { kind: "direct"; run(): Promise<HostPullRequestLookup> };

export function preparedResult(result: HostPullRequestLookup): PreparedRead {
  return { kind: "direct", run: async () => result };
}

const MAX_DOCUMENT_READS = 25;

const batches = new Map<string, QueuedRead[]>();
const pendingReads = new Map<string, Promise<HostPullRequestLookup>>();
const discovered = new Map<
  string,
  { result: HostPullRequestLookup; fetchedAt: number }
>();
const pausedUntil = new Map<string, number>();
const mergeQueueUnsupported = new Set<string>();

async function credentialKey(admitted: AdmittedGitHubHost): Promise<string> {
  const env = admitted.env;
  const token = (
    admitted.host === "github.com" || admitted.host.endsWith(".ghe.com")
      ? GITHUB_TOKEN_VARIABLES
      : ENTERPRISE_TOKEN_VARIABLES
  )
    .map((name) => env[name])
    .find(Boolean);
  if (token)
    return createHash("sha256")
      .update(JSON.stringify([admitted.host, token]))
      .digest("hex");
  const directory = githubConfigDirectory(env) ?? "";
  const profile = await readFile(join(directory, "hosts.yml")).catch(() =>
    Buffer.alloc(0),
  );
  return createHash("sha256")
    .update(JSON.stringify([admitted.host, directory]))
    .update(profile)
    .digest("hex");
}

const CHECK_CONTEXTS_PAGE = 100;
const BRANCH_PULL_REQUESTS_PAGE = 100;

function fields(cursor: string | null, mergeQueue: boolean): string {
  return `number title state url isDraft autoMergeRequest { enabledAt }${mergeQueue ? " isInMergeQueue" : ""}
    baseRefName headRefName headRefOid updatedAt reviewDecision reviewRequests(first: 0) { totalCount }
    mergeStateStatus mergeable isCrossRepository headRepositoryOwner { login }
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: ${CHECK_CONTEXTS_PAGE}${cursor === null ? "" : `, after: ${JSON.stringify(cursor)}`}) {
      nodes { ... on CheckRun { name status conclusion detailsUrl startedAt
          checkSuite { workflowRun { runNumber event workflow { databaseId } } } }
        ... on StatusContext { context state targetUrl createdAt } }
      pageInfo { hasNextPage endCursor }
    } } } } }`;
}

function selection(
  target: ReadTarget,
  alias: string,
  mergeQueue: boolean,
): string {
  if (target.kind === "url")
    return `${alias}: resource(url: ${JSON.stringify(target.url)}) { ... on PullRequest { ${fields(target.cursor, mergeQueue)} } }`;
  return `${alias}: repository(owner: ${JSON.stringify(target.owner)}, name: ${JSON.stringify(target.repository)}) {
    defaultBranchRef { name }
    pullRequests(headRefName: ${JSON.stringify(target.branch)}, first: ${BRANCH_PULL_REQUESTS_PAGE}, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { url state isCrossRepository headRepositoryOwner { login } }
    }
    newest: pullRequests(headRefName: ${JSON.stringify(target.branch)}, first: 1, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { ${fields(null, mergeQueue)} }
    }
  }`;
}

function matchesBranchTarget(
  pr: JsonObject,
  target: Extract<ReadTarget, { kind: "branch" }>,
  defaultBranch: string | null,
): boolean {
  const crossRepository = getBoolean(pr, "isCrossRepository") === true;
  if (target.headOwner === null)
    return (
      !crossRepository &&
      (pr.state === "OPEN" || target.branch !== defaultBranch)
    );
  return (
    crossRepository &&
    getString(
      asObject(pr.headRepositoryOwner) ?? {},
      "login",
    )?.toLowerCase() === target.headOwner.toLowerCase()
  );
}

async function decodeRead(
  value: unknown,
  entry: QueuedRead,
): Promise<HostPullRequestLookup> {
  let raw = asObject(value);
  if (raw === null) return { outcome: "none" };
  if (entry.target.kind === "branch") {
    const target = entry.target;
    const connection = asObject(raw.pullRequests);
    const defaultBranch = getString(
      asObject(raw.defaultBranchRef) ?? {},
      "name",
    );
    const candidates = Array.isArray(connection?.nodes)
      ? connection.nodes.flatMap((node) => {
          const pr = asObject(node);
          return pr !== null && matchesBranchTarget(pr, target, defaultBranch)
            ? [pr]
            : [];
        })
      : [];
    const match =
      candidates.find((pr) => pr.state === "OPEN") ?? candidates[0] ?? null;
    if (match === null) return { outcome: "none" };
    const url = getString(match, "url");
    if (url === null)
      return {
        outcome: "unavailable",
        message: "GitHub returned an invalid pull request",
      };
    const newestNodes = asObject(raw.newest)?.nodes;
    const newest = asObject(Array.isArray(newestNodes) ? newestNodes[0] : null);
    if (newest === null || getString(newest, "url") !== url)
      return enqueueRead(
        { kind: "url", host: target.host, url, cursor: null },
        entry.cwd,
      );
    raw = newest;
  }
  const commits = asObject(raw.commits);
  const nodes = Array.isArray(commits?.nodes) ? commits.nodes : [];
  const commit = asObject(asObject(nodes[0])?.commit);
  const contexts = asObject(asObject(commit?.statusCheckRollup)?.contexts);
  const contextNodes = Array.isArray(contexts?.nodes)
    ? contexts.nodes.flatMap((node): JsonObject[] => {
        const object = asObject(node);
        return object === null ? [] : [object];
      })
    : [];
  const view = normalizeGitHubPullRequestView({
    ...raw,
    statusCheckRollup: contextNodes,
  });
  if (view === null)
    return {
      outcome: "unavailable",
      message: "GitHub returned an invalid pull request",
    };
  view.checks.forEach((check, index) => {
    const run = normalizeCheckWorkflowRun(contextNodes[index] ?? {});
    if (run !== null) checkWorkflowRuns.set(check, run);
  });
  view.inMergeQueue =
    view.isDraft || view.state !== "OPEN"
      ? false
      : getBoolean(raw, "isInMergeQueue");
  const pageInfo = asObject(contexts?.pageInfo);
  if (pageInfo?.hasNextPage === true) {
    const cursor = getString(pageInfo, "endCursor");
    if (
      cursor === null ||
      (entry.target.kind === "url" && cursor === entry.target.cursor)
    )
      return {
        outcome: "unavailable",
        message: "GitHub returned an invalid checks cursor",
      };
    const next = await enqueueRead(
      { kind: "url", host: entry.target.host, url: view.url, cursor },
      entry.cwd,
    );
    if (next.outcome !== "found") return next;
    if (next.pullRequest.headRefOid !== view.headRefOid)
      return {
        outcome: "unavailable",
        message: "Pull request head changed while reading checks",
      };
    view.checks.push(...next.pullRequest.checks);
  }
  view.checks = dropSupersededWorkflowRuns(view.checks);
  return { outcome: "found", pullRequest: view };
}

async function runGraphQLRead(
  query: string,
  entry: QueuedRead,
): Promise<{ stdout: string }> {
  const directory = await mkdtemp(join(tmpdir(), "bb-pr-read-"));
  try {
    const inputPath = join(directory, "query.json");
    await writeFile(inputPath, JSON.stringify({ query }), { mode: 0o600 });
    return await runGh(
      [
        "api",
        "graphql",
        "--hostname",
        entry.host.host,
        "--method",
        "POST",
        "--input",
        inputPath,
      ],
      entry.host,
      {
        cwd: entry.cwd,
        priority: "background",
        timeoutMs: GH_PR_VIEW_TIMEOUT_MS,
        maxBuffer: GH_PR_VIEW_MAX_BUFFER_BYTES,
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function requestBatch(
  entries: QueuedRead[],
  mergeQueue: boolean,
): Promise<{ data: JsonObject | null; errors: JsonObject[] }> {
  const query = `query { ${entries.map((entry, index) => selection(entry.target, `p${index}`, mergeQueue)).join("\n")} rateLimit { remaining resetAt } }`;
  const { stdout } = await runGraphQLRead(query, entries[0]!).catch(
    (error: unknown) => {
      if (
        error instanceof GhCommandError &&
        error.reason === "failed" &&
        error.stdout.trim().startsWith("{")
      )
        return { stdout: error.stdout };
      throw error;
    },
  );
  const response = asObject(JSON.parse(stdout));
  return {
    data: asObject(response?.data),
    errors: Array.isArray(response?.errors)
      ? response.errors.flatMap((error) => {
          const object = asObject(error);
          return object === null ? [] : [object];
        })
      : [],
  };
}

async function flushBatch(group: string): Promise<void> {
  const queued = batches.get(group);
  if (queued === undefined) return;
  batches.delete(group);
  for (let start = 0; start < queued.length; start += MAX_DOCUMENT_READS) {
    const entries = queued.slice(start, start + MAX_DOCUMENT_READS);
    const paused = pausedUntil.get(group) ?? 0;
    if (paused > Date.now()) {
      for (const entry of entries)
        entry.resolve({
          outcome: "unavailable",
          message: `GitHub rate limit: retry after ${new Date(paused).toISOString()}`,
        });
      continue;
    }
    try {
      let { data, errors } = await requestBatch(
        entries,
        !mergeQueueUnsupported.has(group),
      );
      if (
        !mergeQueueUnsupported.has(group) &&
        errors.some((error) =>
          /isInMergeQueue/u.test(getString(error, "message") ?? ""),
        )
      ) {
        mergeQueueUnsupported.add(group);
        ({ data, errors } = await requestBatch(entries, false));
      }
      if (
        errors.some((error) =>
          /rate limit|secondary rate|abuse detection/iu.test(
            getString(error, "message") ?? "",
          ),
        )
      )
        pausedUntil.set(group, Date.now() + 60_000);
      const rate = asObject(data?.rateLimit);
      if (rate?.remaining === 0) {
        const reset = Date.parse(getString(rate, "resetAt") ?? "");
        pausedUntil.set(
          group,
          Number.isFinite(reset) ? reset : Date.now() + 60_000,
        );
      }
      await Promise.all(
        entries.map(async (entry, index) => {
          const alias = `p${index}`;
          const failed = errors.some(
            (error) => !Array.isArray(error.path) || error.path[0] === alias,
          );
          if (failed || data === null || !(alias in data)) {
            entry.resolve({
              outcome: "unavailable",
              message: "GitHub returned no result for this pull request",
            });
            return;
          }
          entry.resolve(await decodeRead(data[alias], entry));
        }),
      );
    } catch (error) {
      const detail = ghFailureDetail(error);
      if (/rate limit|secondary rate|abuse detection/iu.test(detail))
        pausedUntil.set(group, Date.now() + 60_000);
      const result = ghCommandUnavailable(["api", "graphql"], error);
      for (const entry of entries) entry.resolve(result);
    }
  }
}

async function prepareRead(
  target: ReadTarget,
  cwd: string,
  refresh = false,
): Promise<PreparedRead> {
  const host = await AdmittedGitHubHost.admit(target.host, cwd);
  if (host === null) {
    return preparedResult({
      outcome: "unavailable",
      message: admissionRefusal(target.host),
    });
  }
  const group = await credentialKey(host);
  return { kind: "batched", target, cwd, host, group, refresh };
}

export function startRead(
  prepared: PreparedRead,
): Promise<HostPullRequestLookup> {
  if (prepared.kind === "direct") return prepared.run();
  const { target, cwd, host, group, refresh } = prepared;
  const key = `${group}:${JSON.stringify(target)}`;
  if (refresh) discovered.delete(key);
  const cached = discovered.get(key);
  if (
    target.kind === "branch" &&
    cached !== undefined &&
    Date.now() - cached.fetchedAt < 10_000
  )
    return Promise.resolve(cached.result);
  const pending = pendingReads.get(key);
  if (pending !== undefined) return pending;
  const result = new Promise<HostPullRequestLookup>((resolve) => {
    const entries = batches.get(group);
    const entry = { target, cwd, host, resolve };
    if (entries !== undefined) entries.push(entry);
    else {
      batches.set(group, [entry]);
      setTimeout(() => void flushBatch(group), 10);
    }
  })
    .then((lookup) => {
      if (target.kind === "branch" && lookup.outcome !== "unavailable") {
        for (const [cachedKey, value] of discovered)
          if (Date.now() - value.fetchedAt >= 10_000)
            discovered.delete(cachedKey);
        discovered.set(key, { result: lookup, fetchedAt: Date.now() });
      }
      return lookup;
    })
    .finally(() => pendingReads.delete(key));
  pendingReads.set(key, result);
  return result;
}

export async function readPullRequests(
  preparations: readonly Promise<PreparedRead>[],
): Promise<HostPullRequestLookup[]> {
  const prepared = await Promise.all(preparations);
  return Promise.all(prepared.map(startRead));
}

async function enqueueRead(
  target: ReadTarget,
  cwd: string,
  refresh = false,
): Promise<HostPullRequestLookup> {
  return startRead(await prepareRead(target, cwd, refresh));
}

export function prepareUrlRead(
  url: string,
  cwd: string,
): Promise<PreparedRead> {
  return prepareRead(
    { kind: "url", host: new URL(url).host, url, cursor: null },
    cwd,
  );
}

export async function getPullRequestByUrl(
  url: string,
  cwd: string,
): Promise<HostPullRequestLookup> {
  return startRead(await prepareUrlRead(url, cwd));
}
