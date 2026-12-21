import { experimental_BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
  type ExperimentalFakeHostRpcCall,
} from "@get-bb/plugin-sdk/testing";

import { afterEach, describe, expect, it, vi } from "vitest";

import { z } from "zod";

import {
  environmentPullRequestSchema,
  type GitHubPullRequestView,
  type HostPullRequestLookup,
} from "./contract.js";

import plugin, { environmentChangeEffect } from "./server.js";

type Environment = Awaited<
  ReturnType<BbPluginApi["sdk"]["environments"]["get"]>
>;

type EnvironmentChangedSubscribeArgs = Extract<
  Parameters<BbPluginApi["sdk"]["subscribe"]>[0],
  { event: "environment:changed" }
>;

type EnvironmentChangedEvent = Parameters<
  EnvironmentChangedSubscribeArgs["callback"]
>[0];

function environment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    name: null,
    projectId: "project-1",
    hostId: "host-1",
    path: "/work/env-1",
    isGitRepo: true,
    isWorktree: true,
    branchName: "bb/pr",
    baseBranch: null,
    defaultBranch: "main",
    mergeBaseBranch: null,
    status: "ready",
    environmentProviderId: "git-worktree",
    lifecycle: { phase: "active", retireAt: null, teardown: null },
    hostLifecycle: "active",
    environmentProviderSelection: null,
    environmentProviderInstanceKey: null,
    managed: true,
    heldBy: null,
    statusMessage: null,
    workspaceProvisionType: "worktree",
    ...overrides,
  } as Environment;
}

const DISPLAYED_IDENTITY = {
  expectedHeadOid: "a".repeat(40),
  expectedHost: "github.com",
  expectedRepository: "acme/bb",
  expectedNumber: 7,
  expectedBaseRef: "main",
};

const IDENTITY_FLAGS = [
  "--expected-head-oid",
  "a".repeat(40),
  "--expected-host",
  "github.com",
  "--expected-repository",
  "acme/bb",
  "--expected-number",
  "7",
  "--expected-base-ref",
  "main",
];

function view(
  overrides: Partial<GitHubPullRequestView> = {},
): GitHubPullRequestView {
  return {
    number: 7,
    title: "Ship it",
    state: "OPEN",
    url: "https://github.com/acme/bb/pull/7",
    isDraft: false,
    autoMerge: false,
    inMergeQueue: false,
    baseRefName: "main",
    headRefName: "bb/pr",
    headRefOid: null,
    updatedAt: "2026-10-01T00:00:00Z",
    checks: [],
    reviewDecision: null,
    reviewRequestCount: 0,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    ...overrides,
  };
}

type ViewRead = {
  path: string;
  known: { url: string; branchName: string | null } | null;
  refresh: boolean;
};

function viewResults(
  call: ExperimentalFakeHostRpcCall,
  lookup: (read: ViewRead) => HostPullRequestLookup = () => ({
    outcome: "found",
    pullRequest: view(),
  }),
  oid: string | null = null,
) {
  return (call.input as { reads: ViewRead[] }).reads.map((read) => ({
    lookup: lookup(read),
    refs: { oid, branchName: "bb/pr" },
  }));
}

async function setup(options: {
  environments?: Record<string, Environment>;
  host?: Parameters<typeof makeHostResponse>[0];
  callHost?: (call: ExperimentalFakeHostRpcCall) => unknown;
  subscribe?: BbPluginApi["sdk"]["subscribe"];
  listThreadEvents?: BbPluginApi["sdk"]["threads"]["events"]["list"];
  getEnvironment?: (environmentId: string) => Promise<Environment>;
  debug?: (message: string) => void;
  turnCommands?: string[];
}) {
  const environments = options.environments ?? { "env-1": environment() };
  const sdkCalls: string[] = [];
  const whileWatchedHandlers = new Map<
    string,
    Parameters<BbPluginApi["rpc"]["experimental_whileWatched"]>[1]
  >();
  const environmentChangedHandlers: EnvironmentChangedSubscribeArgs["callback"][] =
    [];
  const fake = createFakePluginHost({
    pluginId: "bb--github-pr-status",
    sdk: {
      subscribe: (args) => {
        if (args.event === "environment:changed")
          environmentChangedHandlers.push(args.callback);
        return () => {};
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          sdkCalls.push(`environments.get ${environmentId}`);
          if (options.getEnvironment)
            return options.getEnvironment(environmentId);
          const found = environments[environmentId];
          if (found === undefined) {
            throw new experimental_BbHttpError({
              status: 404,
              code: null,
              message: "Environment not found",
              body: null,
            });
          }
          return found;
        },
      },
      hosts: {
        get: async () => {
          sdkCalls.push("hosts.get");
          return makeHostResponse(options.host);
        },
      },
      ...(options.subscribe === undefined
        ? {}
        : { subscribe: options.subscribe }),
      threads: {
        events: {
          list: async (
            ...args: Parameters<BbPluginApi["sdk"]["threads"]["events"]["list"]>
          ) => {
            sdkCalls.push("threads.events.list");
            if (options.listThreadEvents !== undefined)
              return options.listThreadEvents(...args);
            return [
              ...(options.turnCommands ?? []).map((command, index) => ({
                seq: 3 + index,
                type: "item/started",
                data: { item: { type: "commandExecution", command } },
              })),
              { seq: 1, type: "client/turn/requested", data: {} },
            ];
          },
        },
      },
    },
    experimental_callHostRpc: async (call) => {
      const result = await (
        options.callHost ??
        ((request) =>
          request.method === "views" ? viewResults(request) : { ok: true })
      )(call);
      if (call.method !== "views" || !Array.isArray(result)) return result;
      return result.map((row: unknown) =>
        typeof row === "object" && row !== null && "outcome" in row
          ? { lookup: row, refs: { oid: null, branchName: "bb/pr" } }
          : row,
      );
    },
  });
  const registerWatch = fake.bb.rpc.experimental_whileWatched.bind(fake.bb.rpc);
  vi.spyOn(fake.bb.rpc, "experimental_whileWatched").mockImplementation(
    (method, handler) => {
      whileWatchedHandlers.set(method, handler);
      registerWatch(method, handler);
    },
  );
  const loadPlugin = (bb: BbPluginApi) =>
    plugin(
      options.debug === undefined
        ? bb
        : { ...bb, log: { ...bb.log, debug: options.debug } },
    );
  await loadPlugin(fake.bb);
  return Object.assign(fake, {
    sdkCalls,
    emitEnvironmentChanged(event: EnvironmentChangedEvent) {
      for (const callback of environmentChangedHandlers) callback(event);
    },
    reloadPlugin() {
      return fake.harness.reload(loadPlugin);
    },
    async watchPullRequests(environmentId: string) {
      const handler = whileWatchedHandlers.get("pullRequests");
      if (handler === undefined)
        throw new Error(
          "pullRequests while-watched handler was not registered",
        );
      const controller = new AbortController();
      await handler({ key: environmentId }, controller.signal);
      return () => controller.abort();
    },
  });
}

describe("GitHub PR Status server", () => {
  it.each([
    ["null-prototype rejection", Object.create(null) as unknown],
    [
      "rejection with a throwing toString",
      {
        toString: () => {
          throw new Error("toString failed");
        },
      },
    ],
  ])(
    "keeps invalidation rejection handling safe for %s",
    async (_, failure) => {
      const debugMessages: string[] = [];
      let hostFailure: unknown = null;
      const fake = await setup({
        callHost: (call) => {
          if (call.method === "upstream" && hostFailure !== null)
            throw hostFailure;
          return call.method === "upstream"
            ? { oid: null, branchName: "bb/pr" }
            : call.method === "views"
              ? (call.input as { reads: unknown[] }).reads.map(() => ({
                  outcome: "found",
                  pullRequest: view(),
                }))
              : { ok: true };
        },
        debug: (message) => {
          debugMessages.push(message);
          throw new Error("debug logger failed");
        },
      });
      await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
      const stopWatching = await fake.watchPullRequests("env-1");
      hostFailure = failure;
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        fake.emitEnvironmentChanged({
          entity: "environment",
          type: "changed",
          id: "env-1",
          changes: ["git-refs-changed"],
        });
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off("unhandledRejection", onUnhandled);
        stopWatching();
      }
      expect(unhandled).toEqual([]);
      expect(debugMessages).toContain(
        "Failed to inspect refs for env-1: unprintable error",
      );
    },
  );

  it("keeps the saved-environment voided check handled when formatting and logging throw", async () => {
    const debugMessages: string[] = [];
    let environmentFailure: unknown = null;
    const fake = await setup({
      getEnvironment: async () => {
        if (environmentFailure !== null) throw environmentFailure;
        return environment();
      },
      debug: (message) => {
        debugMessages.push(message);
        throw new Error("debug logger failed");
      },
    });
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    environmentFailure = {
      toString: () => {
        throw new Error("toString failed");
      },
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await fake.reloadPlugin();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(debugMessages).toContain(
      "Failed to check saved environment env-1: unprintable error",
    );
  });

  it.each([
    ["available", { outcome: "found", pullRequest: view() }],
    ["absent", { outcome: "none" }],
    ["unavailable", { outcome: "unavailable", message: "Host suspended" }],
  ] as const)(
    "emits a schema-valid %s row keyed by environment id",
    async (_outcome, lookup) => {
      const fake = await setup({
        callHost: (call) =>
          call.method === "upstream"
            ? { oid: null, branchName: "bb/pr" }
            : (call.input as { reads: unknown[] }).reads.map(() => lookup),
      });

      const result = z.record(z.string(), environmentPullRequestSchema).parse(
        await fake.harness.callRpc("pullRequests", {
          keys: ["env-1"],
        }),
      );

      expect(Object.keys(result)).toEqual(["env-1"]);
      expect(environmentPullRequestSchema.parse(result["env-1"])).toEqual(
        result["env-1"],
      );
      if (_outcome === "available")
        expect(result["env-1"]?.outcome).toBe("available");
      if (_outcome === "absent")
        expect(result["env-1"]).toEqual({ outcome: "absent" });
      if (_outcome === "unavailable")
        expect(result["env-1"]?.outcome).toBe("unavailable");
    },
  );

  afterEach(() => vi.useRealTimers());

  it("keeps identical snapshots unchanged across a real plugin database reload", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = await setup({});
    await fake.harness.callRpc("pullRequests", {
      keys: ["env-1"],
    });
    const next = await fake.harness.reload(plugin);
    const before = next.bb.storage
      .database()
      .prepare("SELECT total_changes() AS n")
      .get();
    vi.setSystemTime(Date.now() + 11_000);
    await next.harness.callRpc("pullRequests", {
      keys: ["env-1"],
    });
    expect(
      next.bb.storage.database().prepare("SELECT total_changes() AS n").get(),
    ).toEqual(before);
    await next.harness.dispose();
  });

  it.each([
    ["stale snapshot shape", JSON.stringify({ number: 7 })],
    ["malformed snapshot JSON", "{invalid"],
  ])("discards %s on reload and refetches", async (_, content) => {
    const fake = await setup({});
    await fake.harness.callRpc("pullRequests", {
      keys: ["env-1"],
    });
    fake.bb.storage
      .database()
      .prepare("UPDATE snapshots SET content = ?")
      .run(content);

    const next = await fake.harness.reload(plugin);
    expect(
      next.bb.storage.database().prepare("SELECT url FROM snapshots").all(),
    ).toEqual([]);
    await expect(
      next.harness.callRpc("pullRequests", { keys: ["env-1"] }),
    ).resolves.toMatchObject({
      "env-1": {
        outcome: "available",
        pullRequest: { number: 7, title: "Ship it" },
      },
    });
    expect(
      next.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);
    await next.harness.dispose();
  });

  it("rediscovers the branch instead of re-reading a settled link, so a newer PR replaces it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const merged = view({
      state: "MERGED",
      url: "https://github.com/acme/bb/pull/6",
      number: 6,
    });
    let branchPullRequest = merged;
    const fake = await setup({
      callHost: (call) =>
        viewResults(call, (read) => ({
          outcome: "found",
          pullRequest: read.known === null ? branchPullRequest : merged,
        })),
    });
    await fake.harness.runCli(["show", "env-1"]);
    branchPullRequest = view({ number: 8 });
    vi.setSystemTime(Date.now() + 11_000);

    await expect(
      fake.harness.runCli(["show", "env-1", "--json"]),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('"number":8'),
    });
    expect(
      fake.harness.experimental_hostRpcCalls
        .filter((call) => call.method === "views")
        .map((call) => call.input),
    ).toEqual([
      { reads: [{ path: "/work/env-1", known: null, refresh: false }] },
      { reads: [{ path: "/work/env-1", known: null, refresh: false }] },
    ]);
  });

  it("re-reads a known PR in one host call and reloads on a ref event only when the upstream moved", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let changed: ((event: { id: string; changes: string[] }) => void) | null =
      null;
    let upstream = "oid-1";
    const fake = await setup({
      subscribe: (({ callback }: { callback: typeof changed }) => {
        changed = callback;
        return () => {};
      }) as never,
      callHost: (call) =>
        call.method === "upstream"
          ? { oid: upstream, branchName: "bb/pr" }
          : viewResults(call, undefined, "oid-1"),
    });
    const methods = () =>
      fake.harness.experimental_hostRpcCalls.map((call) => call.method);
    const stop = fake.harness.experimental_watchRpc("pullRequests", {
      key: "env-1",
    });
    await vi.waitFor(() => expect(methods()).toEqual(["views"]));
    vi.setSystemTime(Date.now() + 11_000);
    await fake.harness.runCli(["show", "env-1"]);

    changed!({ id: "env-1", changes: ["git-refs-changed"] });
    await vi.waitFor(() => expect(methods()).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(methods()).toHaveLength(3);
    upstream = "oid-2";
    changed!({ id: "env-1", changes: ["git-refs-changed"] });
    await vi.waitFor(() => expect(methods()).toHaveLength(5));
    stop();

    expect(methods()).toEqual([
      "views",
      "views",
      "upstream",
      "upstream",
      "views",
    ]);
    expect(
      fake.harness.experimental_hostRpcCalls
        .filter((call) => call.method === "views")
        .map((call) => call.input),
    ).toEqual([
      { reads: [{ path: "/work/env-1", known: null, refresh: false }] },
      ...Array.from({ length: 2 }, () => ({
        reads: [
          {
            path: "/work/env-1",
            known: { url: view().url, branchName: "bb/pr" },
            refresh: false,
          },
        ],
      })),
    ]);
  });

  it("serves cached rows without looking up the environment or machine again", async () => {
    const fake = await setup({});
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    fake.sdkCalls.length = 0;
    await expect(
      fake.harness.callRpc("pullRequests", { keys: ["env-1"] }),
    ).resolves.toMatchObject({
      "env-1": { outcome: "available", pullRequest: { number: 7 } },
    });
    expect(fake.sdkCalls).toEqual([]);
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);
  });

  it("reads every requested environment in one call and one batched host read", async () => {
    const fake = await setup({
      environments: {
        "env-1": environment(),
        "env-2": environment({ id: "env-2", path: "/work/env-2" }),
        "env-plain": environment({ id: "env-plain", isGitRepo: false }),
        "env-asleep": environment({ id: "env-asleep", hostId: "host-2" }),
      },
      callHost: (call) => {
        if (call.hostId === "host-2") throw new Error("Host is suspended");
        return viewResults(call);
      },
    });

    await expect(
      fake.harness.callRpc("pullRequests", {
        keys: ["env-1", "env-2", "env-plain", "env-asleep", "env-missing"],
      }),
    ).resolves.toEqual({
      "env-1": {
        outcome: "available",
        pullRequest: expect.objectContaining({
          number: 7,
          state: "open",
          attention: "none",
        }),
      },
      "env-2": {
        outcome: "available",
        pullRequest: expect.objectContaining({ number: 7 }),
      },
      "env-plain": { outcome: "absent" },
      "env-asleep": { outcome: "unavailable", message: "Host is suspended" },
      "env-missing": { outcome: "absent" },
    });
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toMatchObject([
      {
        method: "views",
        input: {
          reads: [
            { path: "/work/env-1", known: null, refresh: false },
            { path: "/work/env-2", known: null, refresh: false },
          ],
        },
        hostId: "host-1",
      },
      {
        method: "views",
        input: {
          reads: [{ path: "/work/env-1", known: null, refresh: false }],
        },
        hostId: "host-2",
      },
    ]);
  });

  it("sends reads that start within a few milliseconds of each other in one batched host read", async () => {
    const fake = await setup({
      environments: {
        "env-1": environment(),
        "env-2": environment({ id: "env-2", path: "/work/env-2" }),
      },
    });
    await Promise.all([
      fake.harness.callRpc("pullRequests", { keys: ["env-1"] }),
      new Promise((resolve) => setTimeout(resolve, 5)).then(() =>
        fake.harness.callRpc("pullRequests", { keys: ["env-2"] }),
      ),
    ]);
    expect(
      fake.harness.experimental_hostRpcCalls
        .filter((call) => call.method === "views")
        .map((call) => call.input),
    ).toEqual([
      {
        reads: [
          { path: "/work/env-1", known: null, refresh: false },
          { path: "/work/env-2", known: null, refresh: false },
        ],
      },
    ]);
  });

  it("invalidates a watched environment's pull request after a completed turn", async () => {
    const fake = await setup({});
    const stopWatching = await fake.watchPullRequests("env-1");
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);

    fake.harness.experimental_rpcInvalidations.length = 0;
    const emitted = await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ environmentId: "env-1" }),
      lastAssistantText: null,
    });

    expect(emitted.errors).toEqual([]);
    expect(fake.harness.experimental_rpcInvalidations).toContainEqual([
      "environment:env-1",
    ]);
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);
    stopWatching();
  });

  it("does nothing for an unwatched environment after a completed turn", async () => {
    const fake = await setup({});
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    fake.harness.experimental_rpcInvalidations.length = 0;

    const emitted = await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ environmentId: "env-1" }),
      lastAssistantText: null,
    });

    expect(emitted.errors).toEqual([]);
    expect(fake.harness.experimental_rpcInvalidations).toEqual([]);
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);
  });

  it("does not call GitHub when a watched existing PR completes a turn without gh", async () => {
    const fake = await setup({});
    const stopWatching = await fake.watchPullRequests("env-1");
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    fake.harness.experimental_rpcInvalidations.length = 0;

    const emitted = await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ environmentId: "env-1" }),
      lastAssistantText: null,
    });
    expect(emitted.errors).toEqual([]);
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);
    expect(fake.harness.sdk.callsTo("threads.events.list")).toHaveLength(1);
    stopWatching();
  });

  it("refreshes and invalidates when thread event lookup rejects", async () => {
    const fake = await setup({
      listThreadEvents: async () => {
        throw new Error("event history unavailable");
      },
    });
    const stopWatching = await fake.watchPullRequests("env-1");
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    fake.harness.experimental_rpcInvalidations.length = 0;

    const emitted = await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ environmentId: "env-1" }),
      lastAssistantText: null,
    });

    expect(emitted.errors).toEqual([]);
    expect(fake.harness.experimental_rpcInvalidations).toContainEqual([
      "environment:env-1",
    ]);
    await vi.waitFor(() =>
      expect(
        fake.harness.experimental_hostRpcCalls.filter(
          (call) => call.method === "views",
        ),
      ).toHaveLength(2),
    );
    stopWatching();
  });

  it("refreshes and invalidates the watched PR after a failed turn that ran gh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(1_000_000));
    let pullRequest = view();
    const listThreadEvents: BbPluginApi["sdk"]["threads"]["events"]["list"] =
      async () => [
        {
          id: "event-1",
          scope: { kind: "turn", turnId: "turn-1" },
          threadId: "thread-1",
          seq: 2,
          createdAt: 1,
          type: "item/started",
          data: {
            providerThreadId: "provider-thread-1",
            item: {
              type: "commandExecution",
              id: "item-1",
              command: "gh pr edit 7 --title Updated",
              cwd: "/work/env-1",
              status: "completed",
              approvalStatus: null,
            },
          },
        },
      ];
    const fake = await setup({
      listThreadEvents,
      callHost: (call) =>
        call.method === "upstream"
          ? { oid: null, branchName: "bb/pr" }
          : call.method === "views"
            ? (call.input as { reads: unknown[] }).reads.map(() => ({
                outcome: "found",
                pullRequest,
              }))
            : { ok: true },
    });
    const stopWatching = await fake.watchPullRequests("env-1");
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    fake.harness.experimental_rpcInvalidations.length = 0;
    pullRequest = view({ title: "Updated" });
    vi.setSystemTime(new Date(1_011_000));

    const emitted = await fake.harness.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ environmentId: "env-1" }),
      error: "failed after updating the pull request",
    });

    expect(emitted.errors).toEqual([]);
    expect(fake.harness.experimental_rpcInvalidations).toContainEqual([
      "environment:env-1",
    ]);
    await vi.waitFor(async () =>
      expect(
        await fake.harness.callRpc("pullRequests", { keys: ["env-1"] }),
      ).toMatchObject({
        "env-1": { outcome: "available", pullRequest: { title: "Updated" } },
      }),
    );
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(2);
    stopWatching();
  });

  it("refreshes and invalidates when thread event lookup rejects on a later turn", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(1_000_000));
    const listThreadEvents = vi.fn(async () => {
      throw new Error("events unavailable");
    });
    const fake = await setup({ listThreadEvents });
    const stopWatching = await fake.watchPullRequests("env-1");
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);

    fake.harness.experimental_rpcInvalidations.length = 0;
    vi.setSystemTime(new Date(1_011_000));
    const emitted = await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ environmentId: "env-1" }),
      lastAssistantText: null,
    });

    expect(emitted.errors).toEqual([]);
    expect(listThreadEvents).toHaveBeenCalledOnce();
    expect(fake.harness.experimental_rpcInvalidations).toContainEqual([
      "environment:env-1",
    ]);
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    await vi.waitFor(() =>
      expect(
        fake.harness.experimental_hostRpcCalls.filter(
          (call) => call.method === "views",
        ),
      ).toHaveLength(2),
    );
    stopWatching();
  });

  it("looks for a pull request in a watched environment a thread made when that thread goes idle, and in none it is not watching", async () => {
    const fake = await setup({
      environments: {
        "env-1": environment(),
        "env-2": environment({ id: "env-2", path: "/work/env-2" }),
      },
      subscribe: () => () => {},
      callHost: (call) =>
        call.method === "views"
          ? viewResults(call, () => ({ outcome: "none" }))
          : { ok: true },
    });
    const viewReads = () =>
      fake.harness.experimental_hostRpcCalls
        .filter((call) => call.method === "views")
        .flatMap((call) =>
          (call.input as { reads: ViewRead[] }).reads.map((read) => read.path),
        );
    fake.harness.experimental_watchRpc("pullRequests", { key: "env-1" });
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    expect(viewReads()).toEqual(["/work/env-1"]);

    await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        environmentId: null,
        workEnvironmentIds: ["env-2", "env-1"],
      }),
      lastAssistantText: null,
    });
    await vi.waitFor(() =>
      expect(viewReads()).toEqual(["/work/env-1", "/work/env-1"]),
    );
  });

  it("looks for a pull request in every environment a thread works in after a turn that ran gh, watched or not", async () => {
    let created = false;
    const fake = await setup({
      environments: {
        "env-1": environment(),
        "env-2": environment({ id: "env-2", path: "/work/env-2" }),
      },
      subscribe: () => () => {},
      turnCommands: ["git push -u origin HEAD && gh pr create --fill"],
      callHost: (call) =>
        call.method === "views"
          ? viewResults(call, () =>
              created
                ? { outcome: "found", pullRequest: view() }
                : { outcome: "none" },
            )
          : { ok: true },
    });
    const viewReads = () =>
      fake.harness.experimental_hostRpcCalls
        .filter((call) => call.method === "views")
        .flatMap((call) =>
          (call.input as { reads: ViewRead[] }).reads.map((read) => read.path),
        );
    await fake.harness.callRpc("pullRequests", { keys: ["env-1", "env-2"] });
    expect(viewReads()).toEqual(["/work/env-1", "/work/env-2"]);

    created = true;
    await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        environmentId: null,
        workEnvironmentIds: ["env-2", "env-1"],
      }),
      lastAssistantText: null,
    });
    await vi.waitFor(() => expect(viewReads()).toHaveLength(4));
    expect(viewReads().slice(2).sort()).toEqual(["/work/env-1", "/work/env-2"]);
    await expect(
      fake.harness.callRpc("pullRequests", { keys: ["env-1", "env-2"] }),
    ).resolves.toMatchObject({
      "env-1": { outcome: "available", pullRequest: { number: 7 } },
      "env-2": { outcome: "available", pullRequest: { number: 7 } },
    });
  });

  it("leaves unwatched environments alone after a turn that did not run gh", async () => {
    const fake = await setup({
      subscribe: () => () => {},
      turnCommands: ["git push", "echo gh-pages"],
      callHost: (call) =>
        call.method === "views"
          ? viewResults(call, () => ({ outcome: "none" }))
          : { ok: true },
    });
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ environmentId: "env-1" }),
      lastAssistantText: null,
    });
    await vi.waitFor(() =>
      expect(fake.sdkCalls).toContain("threads.events.list"),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "views",
      ),
    ).toHaveLength(1);
  });

  it("refuses actions without calling a machine that isn't available", async () => {
    const fake = await setup({
      host: {
        name: "Sandbox",
        status: "disconnected",
        lifecycle: {
          phase: "suspended",
          suspendedAt: 1,
          message: null,
          pendingLog: "",
          teardown: null,
        },
      },
    });

    await expect(
      fake.harness.callRpc("merge", {
        environmentId: "env-1",
        method: "squash",
        expectedHeadOid: "a".repeat(40),
        expectedHost: "github.com",
        expectedRepository: "acme/bb",
        expectedNumber: 7,
        expectedBaseRef: "main",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Sandbox isn't available"),
    });
    expect(fake.harness.experimental_hostRpcCalls).toEqual([]);
  });

  it("checks the current pull request state before running an action", async () => {
    const fake = await setup({});

    await expect(
      fake.harness.callRpc("markReady", {
        environmentId: "env-1",
        ...DISPLAYED_IDENTITY,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "Pull request is not a draft",
    });
    await expect(
      fake.harness.callRpc("merge", {
        environmentId: "env-1",
        method: "rebase",
        expectedHeadOid: "a".repeat(40),
        expectedHost: "github.com",
        expectedRepository: "acme/bb",
        expectedNumber: 7,
        expectedBaseRef: "main",
      }),
    ).resolves.toEqual({ message: "Pull request merge started" });
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "act",
      ),
    ).toMatchObject([
      {
        input: {
          path: "/work/env-1",
          url: "https://github.com/acme/bb/pull/7",
          action: {
            operation: "merge",
            method: "rebase",
            expectedHeadOid: "a".repeat(40),
          },
        },
        hostId: "host-1",
      },
    ]);
  });

  it("prechecks a known pull request by its URL and acts on that URL", async () => {
    const fake = await setup({});
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });

    await fake.harness.callRpc("merge", {
      environmentId: "env-1",
      method: "squash",
      ...DISPLAYED_IDENTITY,
    });

    const calls = fake.harness.experimental_hostRpcCalls;
    expect(
      calls.filter((call) => call.method === "views").map((call) => call.input),
    ).toEqual([
      { reads: [{ path: "/work/env-1", known: null, refresh: false }] },
      {
        reads: [
          {
            path: "/work/env-1",
            known: {
              url: "https://github.com/acme/bb/pull/7",
              branchName: "bb/pr",
            },
            refresh: true,
          },
        ],
      },
    ]);
    expect(calls.find((call) => call.method === "act")?.input).toEqual({
      path: "/work/env-1",
      url: "https://github.com/acme/bb/pull/7",
      action: { operation: "merge", method: "squash", ...DISPLAYED_IDENTITY },
    });
  });

  function workspaceHost(workspace: {
    branchName: string;
    byUrl: Record<string, GitHubPullRequestView>;
    byBranch: Record<string, GitHubPullRequestView>;
  }) {
    return (call: ExperimentalFakeHostRpcCall) =>
      call.method === "views"
        ? (call.input as { reads: ViewRead[] }).reads.map((read) => ({
            lookup: {
              outcome: "found",
              pullRequest:
                read.known !== null &&
                read.known.branchName === workspace.branchName
                  ? workspace.byUrl[read.known.url]
                  : workspace.byBranch[workspace.branchName],
            },
            refs: { oid: null, branchName: workspace.branchName },
          }))
        : call.method === "upstream"
          ? { oid: null, branchName: workspace.branchName }
          : { ok: true };
  }

  it("rediscovers the branch when the known pull request has closed, and acts on the newer one", async () => {
    const closedUrl = "https://github.com/acme/bb/pull/6";
    const workspace = {
      branchName: "bb/pr",
      byUrl: {
        [closedUrl]: view({ number: 6, url: closedUrl, state: "CLOSED" }),
      },
      byBranch: { "bb/pr": view({ number: 6, url: closedUrl }) },
    };
    const fake = await setup({ callHost: workspaceHost(workspace) });
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    workspace.byBranch["bb/pr"] = view({
      number: 8,
      url: "https://github.com/acme/bb/pull/8",
    });

    await fake.harness.callRpc("merge", {
      environmentId: "env-1",
      method: "squash",
      ...DISPLAYED_IDENTITY,
    });

    expect(
      fake.harness.experimental_hostRpcCalls.find(
        (call) => call.method === "act",
      )?.input,
    ).toMatchObject({ url: "https://github.com/acme/bb/pull/8" });
  });

  it("acts on the current branch's pull request when the known one belongs to another branch", async () => {
    const oldUrl = "https://github.com/acme/bb/pull/6";
    const oldPullRequest = view({
      number: 6,
      url: oldUrl,
      headRefName: "bb/old",
    });
    const workspace = {
      branchName: "bb/old",
      byUrl: { [oldUrl]: oldPullRequest },
      byBranch: { "bb/old": oldPullRequest, "bb/pr": view() },
    };
    const fake = await setup({ callHost: workspaceHost(workspace) });
    await fake.harness.callRpc("pullRequests", { keys: ["env-1"] });
    workspace.branchName = "bb/pr";
    await expect(
      fake.harness.callRpc("markReady", {
        environmentId: "env-1",
        ...DISPLAYED_IDENTITY,
      }),
    ).rejects.toMatchObject({ message: "Pull request is not a draft" });

    await fake.harness.callRpc("merge", {
      environmentId: "env-1",
      method: "squash",
      ...DISPLAYED_IDENTITY,
    });

    expect(
      fake.harness.experimental_hostRpcCalls.find(
        (call) => call.method === "act",
      )?.input,
    ).toMatchObject({ url: "https://github.com/acme/bb/pull/7" });
  });

  it("returns the gh failure as a refusal and the CLI prints it", async () => {
    const fake = await setup({
      callHost: (call) =>
        call.method === "views"
          ? viewResults(call, () => ({
              outcome: "found",
              pullRequest: view({ isDraft: true }),
            }))
          : { ok: false, message: "gh pr ready failed: HTTP 403" },
    });

    await expect(
      fake.harness.callRpc("markReady", {
        environmentId: "env-1",
        ...DISPLAYED_IDENTITY,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "gh pr ready failed: HTTP 403",
    });
    await expect(
      fake.harness.runCli(["ready", "env-1", ...IDENTITY_FLAGS]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("gh pr ready failed: HTTP 403"),
    });
  });

  it.each([
    ["ready", "markReady", "ready"],
    ["draft", "markDraft", "draft"],
  ] as const)(
    "%s passes the displayed identity to the host",
    async (command, method, operation) => {
      const fake = await setup({
        callHost: (call) =>
          call.method === "upstream"
            ? { oid: null, branchName: "bb/pr" }
            : call.method === "views"
              ? (call.input as { reads: unknown[] }).reads.map(() => ({
                  outcome: "found",
                  pullRequest: view({ isDraft: command === "ready" }),
                }))
              : { ok: true },
      });

      await fake.harness.callRpc(method, {
        environmentId: "env-1",
        ...DISPLAYED_IDENTITY,
      });
      await fake.harness.runCli([command, "env-1", ...IDENTITY_FLAGS]);

      const acts = fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "act",
      );
      expect(acts).toHaveLength(2);
      for (const act of acts)
        expect(act.input).toMatchObject({
          action: { operation, ...DISPLAYED_IDENTITY },
        });
    },
  );

  describe.each(["ready", "draft", "merge"] as const)(
    "the CLI %s identity flags",
    (command) => {
      it.each([
        ["--expected-head-oid", "needs the head commit you reviewed"],
        ["--expected-host", "needs --expected-host"],
        ["--expected-repository", "needs --expected-repository"],
        ["--expected-number", "needs --expected-number"],
        ["--expected-base-ref", "needs --expected-base-ref"],
      ])(
        "refuses when %s is left out and makes no host call",
        async (flag, message) => {
          const fake = await setup({});
          const flagIndex = IDENTITY_FLAGS.indexOf(flag);
          const flags = IDENTITY_FLAGS.filter(
            (_value, index) => index !== flagIndex && index !== flagIndex + 1,
          );

          await expect(
            fake.harness.runCli([command, "env-1", ...flags]),
          ).resolves.toMatchObject({
            exitCode: 1,
            stderr: expect.stringContaining(message),
          });
          expect(fake.harness.experimental_hostRpcCalls).toEqual([]);
        },
      );
    },
  );

  it.each(["ready", "draft"])(
    "the CLI refuses %s without the displayed identity and starts no host action",
    async (command) => {
      const fake = await setup({});

      await expect(
        fake.harness.runCli([command, "env-1"]),
      ).resolves.toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining("needs the head commit you reviewed"),
      });
      await expect(
        fake.harness.runCli([command, "env-1", ...IDENTITY_FLAGS.slice(0, 2)]),
      ).resolves.toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining("needs --expected-host"),
      });
      expect(
        fake.harness.experimental_hostRpcCalls.filter(
          (call) => call.method === "act",
        ),
      ).toEqual([]);
    },
  );

  it("the CLI refuses a merge without the reviewed head commit and starts no host action", async () => {
    const fake = await setup({});

    await expect(
      fake.harness.runCli(["merge", "env-1"]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining(
        "Merge needs the head commit you reviewed: pass --expected-head-oid <oid> (shown as 'Head commit' by `bb pull-request`)",
      ),
    });
    expect(
      fake.harness.experimental_hostRpcCalls.filter(
        (call) => call.method === "act",
      ),
    ).toEqual([]);
  });

  it("the CLI prints the host's changed-since-shown refusal for a mismatched head commit", async () => {
    const fake = await setup({
      callHost: (call) =>
        call.method === "upstream"
          ? { oid: null, branchName: "bb/pr" }
          : call.method === "views"
            ? (call.input as { reads: unknown[] }).reads.map(() => ({
                outcome: "found",
                pullRequest: view(),
              }))
            : {
                ok: false,
                message:
                  "The pull request changed since it was shown. Refresh it and try again",
              },
    });

    await expect(
      fake.harness.runCli([
        "merge",
        "env-1",
        "--expected-head-oid",
        "b".repeat(40),
        "--expected-host",
        "github.com",
        "--expected-repository",
        "acme/bb",
        "--expected-number",
        "7",
        "--expected-base-ref",
        "main",
      ]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining(
        "The pull request changed since it was shown. Refresh it and try again",
      ),
    });
  });

  it.each([
    [["status-changed"], "refresh"],
    [["environment-created"], "refresh"],
    [["environment-deleted"], "refresh"],
    [["metadata-changed"], "branch"],
    [["git-refs-changed", "metadata-changed"], "branch"],
    [["git-refs-changed"], "invalidate"],
    [["git-branches-changed"], null],
    [["work-status-changed"], null],
  ] as const)(
    "maps environment changes %j to %s, re-checking only where main did",
    (changes, effect) => {
      expect(environmentChangeEffect(changes)).toBe(effect);
    },
  );
});
