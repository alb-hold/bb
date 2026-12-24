import { describe, expect, it, vi } from "vitest";

import * as domain from "@bb/domain";

import type { ThreadGitDiffResponse } from "bb-plugin-bb--git/contract";

import type {
  EnvironmentPullRequest,
  PullRequest,
} from "bb-plugin-bb--github-pr-status/contract";

import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  createClientMock,
  runCommand,
  stubServerApi,
  type CommandRegistrar,
} from "../helpers/command-output-harness.js";

import * as fixtures from "../helpers/command-output-fixtures.js";

import { registerThreadCommands } from "../../commands/thread/index.js";

import { printExecutionProfile } from "../../commands/thread/show.js";

describe("bb thread show command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  function stubThreadApi(handlers: Parameters<typeof stubServerApi>[0]): void {
    stubServerApi({
      "v1.threads.:id.head-state.$get": fixtures.makeEmptyHeadStateGetMock(),
      "v1.threads.:id.child-summary.$get": vi.fn(async () => ({
        nonDeletedChildCount: 0,
        unarchivedDescendantCount: 0,
        working: 0,
        waiting: 0,
        idle: 0,
        failed: 0,
        totalTokens: 0,
        children: [],
      })),
      "v1.threads.:id.spend-summary.$get": vi.fn(async () => ({
        historyComplete: false,
        providerId: "codex",
        total: {
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningOutputTokens: null,
          totalTokens: null,
        },
        turns: [],
      })),
      ...handlers,
    });
  }

  it.each(
    [false, true].flatMap((pending) =>
      [false, true].map((json) => ({ pending, json })),
    ),
  )("shows pending input=$pending in json=$json", async ({ pending, json }) => {
    const thread = {
      ...fixtures.makeThreadResponse({
        id: "thr-question",
        projectId: "project-question",
        providerId: "codex",
        status: "active",
      }),
      hasPendingInteraction: pending,
      runtime: { displayStatus: "active", failure: null },
    };
    stubThreadApi({
      "v1.threads.:id.$get": async () => thread,
      "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
    });
    await runCommand(
      ["thread", "show", thread.id, ...(json ? ["--json"] : [])],
      register,
    );
    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    if (json)
      expect(JSON.parse(output).thread.hasPendingInteraction).toBe(pending);
    else
      expect(output).toContain(`Status: ${pending ? "needs-input" : "active"}`);
  });

  it.each([0, 2])(
    "shows %i queued messages waiting behind an open question",
    async (queuedMessageCount) => {
      const thread = {
        ...fixtures.makeThreadResponse({
          id: "thr-held",
          projectId: "project-held",
          providerId: "claude-code",
          status: "active",
        }),
        hasPendingInteraction: true,
        queuedMessageCount,
        runtime: { displayStatus: "active", failure: null },
      };
      stubThreadApi({
        "v1.threads.:id.$get": async () => thread,
        "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
      });
      await runCommand(["thread", "show", thread.id], register);
      const lines = collectLogLines(vi.mocked(console.log));
      expect(lines.filter((line) => line.includes("Queued messages:"))).toEqual(
        queuedMessageCount === 0 ? [] : ["  Queued messages: 2"],
      );
    },
  );

  it.each(
    [false, true].flatMap((clean) =>
      [false, true].map((json) => ({ clean, json })),
    ),
  )(
    "uses non-error display for clean=$clean in show json=$json",
    async ({ clean, json }) => {
      const thread = {
        ...fixtures.makeThreadResponse({
          id: "thr-exit-show",
          projectId: "project-exit",
          providerId: "codex",
          status: "error",
        }),
        runtime: {
          displayStatus: "error",
          failure: null,
          ...(clean ? { nativeSessionExit: "clean" } : {}),
        },
      };
      const events = vi.fn(async () => []);
      stubThreadApi({
        "v1.threads.:id.$get": async () => thread,
        "v1.threads.:id.events.$get": events,
        "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
      });
      await runCommand(
        ["thread", "show", thread.id, ...(json ? ["--json"] : [])],
        register,
      );
      const output = collectLogLines(vi.mocked(console.log)).join("\n");
      if (json) {
        const row = JSON.parse(output).thread;
        expect(row.status).toBe(clean ? "idle" : "error");
        expect(row.runtime.nativeSessionExit).toBe(clean ? "clean" : undefined);
      } else expect(output).toContain(`Status: ${clean ? "idle" : "error"}`);
      expect(events).toHaveBeenCalledTimes(clean ? 0 : 1);
    },
  );

  it("prints stored and next-turn models when they differ", () => {
    printExecutionProfile({
      lastRequested: null,
      overrides: { model: "claude-opus-5-5", reasoningLevel: null },
      nextTurn: {
        model: "claude-sonnet-5-5",
        reasoningLevel: "medium",
        permissionMode: "auto",
        serviceTier: "default",
        source: "client/turn/requested",
      },
      executed: null,
    });

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "    Model comparison: stored override claude-opus-5-5; next turn claude-sonnet-5-5",
    );
  });

  function stubPullRequestRpc(
    environmentId: string,
    row: EnvironmentPullRequest,
  ): { urls: string[]; bodies: unknown[] } {
    const urls: string[] = [];
    const bodies: unknown[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      urls.push(String(input));
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({ ok: true, result: { [environmentId]: row } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    return { urls, bodies };
  }

  function stubGitRpc(result: unknown): { urls: string[]; bodies: unknown[] } {
    const urls: string[] = [];
    const bodies: unknown[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const body: unknown = JSON.parse(String(init?.body));
      if (url.includes("/plugins/bb--git/")) {
        urls.push(url);
        bodies.push(body);
        return new Response(JSON.stringify({ ok: true, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ ok: true, result: { "": { outcome: "absent" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    return { urls, bodies };
  }

  function makePullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
    return {
      number: 42,
      title: "Review thread show",
      state: "open",
      url: "https://github.com/example/bb/pull/42",
      baseRefName: "main",
      headRefName: "bb/thread-show-pr",
      headRefOid: "a".repeat(40),
      updatedAt: "2026-06-24T12:00:00.000Z",
      autoMerge: false,
      inMergeQueue: false,
      checks: {
        state: "passing",
        totalCount: 3,
        passedCount: 3,
        failedCount: 0,
        pendingCount: 0,
      },
      review: {
        state: "review_required",
        reviewRequestCount: 1,
      },
      mergeability: {
        state: "mergeable",
        mergeStateStatus: "CLEAN",
        mergeable: "MERGEABLE",
      },
      attention: "ready_to_merge",
      ...overrides,
    };
  }

  it("bb thread show prints the provider, and the model and reasoning level the next turn uses", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-execution-1",
      projectId: "proj-1",
      providerId: "claude-code",
      status: "idle",
    });
    const executionOptions: domain.ResolvedThreadExecutionOptions = {
      model: "claude-haiku-5-5",
      reasoningLevel: "low",
      serviceTier: "default",
      permissionMode: "auto",
      source: "client/turn/requested",
    };
    const executionOptionsGet =
      fixtures.makeDefaultExecutionOptionsGetMock(executionOptions);
    stubServerApi({
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.head-state.$get": fixtures.makeEmptyHeadStateGetMock(),
      "v1.threads.:id.default-execution-options.$get": executionOptionsGet,
    });

    await runCommand(["thread", "show", "thread-execution-1"], register);

    expect(executionOptionsGet).toHaveBeenCalledWith({
      param: { id: "thread-execution-1" },
    });
    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toEqual(
      expect.arrayContaining([
        "  Provider: claude-code",
        "  Model: claude-haiku-5-5",
        "  Reasoning level: low",
      ]),
    );

    vi.mocked(console.log).mockClear();
    await runCommand(
      ["thread", "show", "thread-execution-1", "--json"],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toMatchObject({ thread, executionOptions });
  });

  it("bb thread show reports a failed turn and whether a retry is queued", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-failed-turn",
      projectId: "proj-1",
      providerId: "claude-code",
      status: "error",
      failedTurn: {
        turnRequestId: "creq_failed",
        inputAccepted: false,
        retryQueued: false,
      },
    });
    const get = vi.fn(async () => thread);
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.events.$get": vi.fn(async () => []),
      "v1.threads.:id.head-state.$get": fixtures.makeEmptyHeadStateGetMock(),
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(["thread", "show", "thread-failed-turn"], register);
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Failed turn: creq_failed (the agent never received it; retry with bb thread retry thread-failed-turn)",
    );

    vi.mocked(console.log).mockClear();
    get.mockResolvedValue({
      ...thread,
      failedTurn: {
        turnRequestId: "creq_failed",
        inputAccepted: true,
        retryQueued: true,
      },
    });
    await runCommand(["thread", "show", "thread-failed-turn"], register);
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Failed turn: creq_failed (the agent received it; a retry is queued)",
    );
  });

  it.each([
    {
      flag: "archived",
      stamp: { archivedAt: 1_700_000_000_000 },
      label: "(archived ",
    },
    {
      flag: "pinned",
      stamp: { pinnedAt: 1_700_000_000_000 },
      label: "Pinned:",
    },
  ])(
    "bb thread show prints $flag timestamp for $flag threads",
    async ({ flag, stamp, label }) => {
      const thread = fixtures.makeThreadResponse({
        id: `thread-${flag}-1`,
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
        createdAt: 1,
        updatedAt: 2,
        ...stamp,
      });
      const get = vi.fn(async () => thread);
      const timelineGet = fixtures.makeEmptyTimelineGetMock();
      stubThreadApi({
        "v1.threads.:id.$get": get,
        "v1.threads.:id.timeline.$get": timelineGet,
      });

      await runCommand(["thread", "show", `thread-${flag}-1`], register);

      expect(get).toHaveBeenCalledWith({
        param: { id: `thread-${flag}-1` },
      });
      expect(timelineGet).not.toHaveBeenCalled();
      const lines = collectLogLines(vi.mocked(console.log));
      expect(lines.some((line) => line.includes(label))).toBe(true);
    },
  );

  it("bb thread show prints the latest failed turn error", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-error",
      projectId: "proj-1",
      providerId: "codex",
      status: "error",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const events = vi.fn(async () => [
      {
        id: "event-turn-completed",
        threadId: thread.id,
        type: "turn/completed",
        data: {
          status: "failed",
          error: { message: "Agent stopped the turn: refusal" },
        },
        createdAt: 2,
        sequence: 2,
      },
    ]);
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubThreadApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.events.$get": events,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(["thread", "show", thread.id], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Error: Agent stopped the turn: refusal",
    );
    expect(events).toHaveBeenCalledWith({
      param: { id: thread.id },
      query: {
        limit: "100",
        order: "desc",
        types: "system/error,turn/completed",
      },
    });
  });

  it("bb thread show --self resolves from BB_THREAD_ID", async () => {
    vi.stubEnv("BB_THREAD_ID", "thread-show-self");
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-self",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(["thread", "show", "--self"], register);

    expect(get).toHaveBeenCalledWith({
      param: { id: "thread-show-self" },
    });
    expect(collectLogLines(vi.mocked(console.error))).toEqual([]);
  });

  it("loads timeline rows for the on-demand token usage analysis", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-usage-analysis",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const latestTimeline = fixtures.makeTimelineResponse([]);
    latestTimeline.timelinePage.olderCursor = {
      anchorId: "older-anchor",
      anchorSeq: 20,
    };
    const middleTimeline = fixtures.makeTimelineResponse([]);
    middleTimeline.timelinePage.olderCursor = {
      anchorId: "oldest-anchor",
      anchorSeq: 10,
    };
    const timelineGet = vi.fn(
      async ({ query }: { query: Record<string, string> }) =>
        query.beforeAnchorSeq === undefined
          ? latestTimeline
          : query.beforeAnchorSeq === "20"
            ? middleTimeline
            : fixtures.makeTimelineResponse([]),
    );
    stubThreadApi({
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.timeline.$get": timelineGet,
      "v1.threads.:id.spend-summary.$get": vi.fn(async () => ({
        historyComplete: false,
        providerId: "codex",
        total: {
          inputTokens: 22,
          cachedInputTokens: 2_100_000,
          outputTokens: 5_900,
          reasoningOutputTokens: 0,
          totalTokens: 2_105_922,
        },
        turns: [
          {
            turnId: "pruned-turn",
            model: null,
            inputTokens: null,
            cachedInputTokens: null,
            outputTokens: null,
            reasoningOutputTokens: null,
            totalTokens: null,
          },
        ],
      })),
    });

    await runCommand(["thread", "show", thread.id, "--usage"], register);

    expect(timelineGet).toHaveBeenCalledTimes(3);
    expect(timelineGet.mock.calls.map(([request]) => request.query)).toEqual([
      {},
      { beforeAnchorId: "older-anchor", beforeAnchorSeq: "20" },
      { beforeAnchorId: "oldest-anchor", beforeAnchorSeq: "10" },
    ]);
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  History: partial",
    );
    expect(collectLogLines(vi.mocked(console.log)).join("\n")).toContain(
      "  Weather: clear · cache reuse 100% · context fill unavailable",
    );
    expect(collectLogLines(vi.mocked(console.log)).join("\n")).toContain(
      "  Rules: overall weather follows durable thread cache reuse",
    );
  });

  it("bb thread show --work-status prints non-git environment message", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-work-status",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-work-status",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-work-status",
      projectId: "proj-1",
      hostId: "host-1",
      isGitRepo: false,
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const rpc = stubGitRpc({
      outcome: "not_applicable",
      reason: "non_git_environment",
      message: "Workspace is not a Git repository.",
    });
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(
      ["thread", "show", "thread-show-work-status", "--work-status"],
      register,
    );

    expect(rpc.urls).toEqual([
      "http://server/api/v1/plugins/bb--git/rpc/workspaceStatus",
    ]);
    expect(rpc.bodies).toEqual([
      { environmentId: "env-work-status", mergeBaseBranch: "main" },
    ]);
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Work status: Workspace is not a Git repository.",
    );
    expect(collectLogLines(vi.mocked(console.error))).toEqual([
      "bb thread show --work-status is deprecated and will be removed. Use:\n  bb git status env-work-status --merge-base-branch main",
    ]);
  });

  it("bb thread show rejects combining a thread id with --self", async () => {
    vi.stubEnv("BB_THREAD_ID", "thread-show-self");

    await expect(
      runCommand(["thread", "show", "thread-explicit", "--self"], register),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: Cannot combine a thread ID argument with --self.",
    );
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it("bb thread show --git-diff uses the environment base branch before the repository default", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-diff-base",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-diff-base",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-diff-base",
      projectId: "proj-1",
      hostId: "host-1",
      baseBranch: "release",
      defaultBranch: "main",
      mergeBaseBranch: null,
      createdAt: 1,
      updatedAt: 2,
    });
    const gitDiff: ThreadGitDiffResponse = {
      diff: "",
      files: "M\tsrc/file.ts\n",
      mergeBaseRef: "abc1234",
      shortstat: " 1 file changed, 1 insertion(+)",
      truncated: false,
    };
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const rpc = stubGitRpc({ outcome: "available", diff: gitDiff });
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(
      ["thread", "show", "thread-show-diff-base", "--git-diff"],
      register,
    );

    expect(rpc.bodies).toEqual([
      {
        environmentId: "env-diff-base",
        target: { type: "all", mergeBaseBranch: "release" },
      },
    ]);
    expect(collectLogLines(vi.mocked(console.error))).toEqual([
      "bb thread show --git-diff is deprecated and will be removed. Use:\n  bb git diff env-diff-base --target all --merge-base-branch release",
    ]);
  });

  it("bb thread show names the bb git commands for every deprecated git flag", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-deprecated",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-deprecated",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-deprecated",
      projectId: "proj-1",
      hostId: "host-1",
      mergeBaseBranch: "develop",
      createdAt: 1,
      updatedAt: 2,
    });
    stubGitRpc({
      outcome: "not_applicable",
      reason: "non_git_environment",
      message: "Workspace is not a Git repository.",
    });
    stubServerApi({
      "v1.environments.:id.$get": vi.fn(async () => environment),
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.head-state.$get": fixtures.makeEmptyHeadStateGetMock(),
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(
      [
        "thread",
        "show",
        "thread-show-deprecated",
        "--work-status",
        "--git-diff",
        "--diff-target",
        "commit",
        "--diff-sha",
        "abc1234",
        "--json",
      ],
      register,
    );

    expect(collectLogLines(vi.mocked(console.error))).toEqual([
      [
        "bb thread show --work-status, --git-diff, --diff-target, --diff-sha are deprecated and will be removed. Use:",
        "  bb git status env-deprecated --merge-base-branch develop --json",
        "  bb git diff env-deprecated --target commit --sha abc1234 --json",
      ].join("\n"),
    ]);
    const payload: unknown = JSON.parse(
      String(vi.mocked(console.log).mock.calls[0]?.[0]),
    );
    expect(payload).toMatchObject({ workStatus: null, gitDiff: null });
  });

  it("bb thread show --git-diff renders an available uncommitted diff response", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-uncommitted-diff",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-uncommitted-diff",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-uncommitted-diff",
      projectId: "proj-1",
      hostId: "host-1",
      createdAt: 1,
      updatedAt: 2,
    });
    const rpc = stubGitRpc({
      outcome: "available",
      diff: {
        diff: "diff --git a/smoke.txt b/smoke.txt\nnew file mode 100644\n",
        files: "A\tsmoke.txt\n",
        mergeBaseRef: null,
        shortstat: "1 file changed\n",
        truncated: false,
      },
    });
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(
      [
        "thread",
        "show",
        "thread-show-uncommitted-diff",
        "--git-diff",
        "--diff-target",
        "uncommitted",
      ],
      register,
    );

    expect(rpc.bodies).toEqual([
      {
        environmentId: "env-uncommitted-diff",
        target: { type: "uncommitted" },
      },
    ]);
    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output).toContain("Git diff:");
    expect(output).toContain("A\tsmoke.txt");
    expect(output).toContain("Summary: 1 file changed");
    expect(output).toContain("diff --git a/smoke.txt b/smoke.txt");
  });

  it("bb thread show prints pull request details for the thread environment", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-pr",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-show-pr",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-show-pr",
      projectId: "proj-1",
      hostId: "host-1",
      branchName: "bb/thread-show-pr",
      createdAt: 1,
      updatedAt: 2,
    });
    const pullRequest = makePullRequest({
      title: "Show pull requests in thread show",
      attention: "ready_to_merge",
    });
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const rpc = stubPullRequestRpc("env-show-pr", {
      outcome: "available",
      pullRequest,
    });
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(["thread", "show", "thread-show-pr"], register);

    expect(rpc.urls).toEqual([
      "http://server/api/v1/plugins/bb--github-pr-status/rpc/pullRequests",
    ]);
    expect(rpc.bodies).toEqual([{ keys: ["env-show-pr"] }]);
    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output.indexOf("Environment:")).toBeLessThan(
      output.indexOf("Pull request:"),
    );
    expect(output).toContain(
      "Pull request: #42 open - Show pull requests in thread show",
    );
    expect(output).toContain("#42 open - Show pull requests in thread show");
    expect(output).toContain("https://github.com/example/bb/pull/42");
    expect(output).toContain("Branch:       bb/thread-show-pr -> main");
    expect(output).toContain(
      "Checks:       passing (3 passed, 0 failed, 0 pending, 3 total)",
    );
    expect(output).toContain("Review:       review_required (1 requested)");
    expect(output).toContain("Merge:        mergeable");
  });

  it("bb thread show lists each environment a server thread made with its own pull request", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-work-env",
      projectId: "proj-1",
      providerId: "bb-harness",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
      workEnvironmentIds: ["env-made-newest", "env-made-older"],
    });
    const pullRequest = makePullRequest({ title: "Made by a server thread" });
    const environmentGet = vi.fn();
    const rpc = stubPullRequestRpc("env-made-newest", {
      outcome: "available",
      pullRequest,
    });
    stubServerApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.head-state.$get": fixtures.makeEmptyHeadStateGetMock(),
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(["thread", "show", "thread-show-work-env"], register);

    expect(rpc.bodies).toEqual([
      { keys: ["env-made-newest"] },
      { keys: ["env-made-older"] },
    ]);
    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines.some((line) => line.startsWith("  Environment:"))).toBe(false);
    const newest = lines.indexOf("  Work environment: env-made-newest");
    const older = lines.indexOf("  Work environment: env-made-older");
    expect(newest).toBeGreaterThan(-1);
    expect(lines[newest + 1]).toBe(
      "    Pull request: #42 open - Made by a server thread",
    );
    expect(older).toBeGreaterThan(newest);
    expect(lines[older + 1]).toBe("    Pull request: none");
  });

  it("bb thread show reports a failed pull request lookup distinctly from none", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-show-pr-down",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-show-pr-down",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-show-pr-down",
      projectId: "proj-1",
      hostId: "host-1",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    stubPullRequestRpc("env-show-pr-down", {
      outcome: "unavailable",
      message: "gh pr view failed: authentication required",
    });
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(["thread", "show", "thread-show-pr-down"], register);

    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output).toContain("Pull request: unavailable");
    expect(output).toContain("gh pr view failed: authentication required");
    expect(output).not.toContain("Pull request: none");
  });

  it("prints token kinds and child agent states", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-spend-show",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    stubThreadApi({
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
      "v1.threads.:id.spend-summary.$get": vi.fn(async () => ({
        historyComplete: true,
        providerId: "codex",
        total: {
          inputTokens: 1_200,
          cachedInputTokens: 300,
          outputTokens: 80_000,
          reasoningOutputTokens: 12_000,
          totalTokens: 81_500,
        },
        turns: [
          {
            turnId: "turn-1",
            model: null,
            inputTokens: 1_000,
            cachedInputTokens: null,
            outputTokens: 20,
            reasoningOutputTokens: 4,
            totalTokens: 1_020,
          },
        ],
      })),
      "v1.threads.:id.child-summary.$get": vi.fn(async () => ({
        nonDeletedChildCount: 2,
        unarchivedDescendantCount: 2,
        working: 1,
        waiting: 0,
        idle: 1,
        failed: 0,
        totalTokens: 64_400_000,
        children: [],
      })),
    });

    await runCommand(["thread", "show", thread.id], register);

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain(
      "  Thread: Input (uncached) 1.2K · Out 80K · Reasoning (within output) 12K · Cached 300 · Σ 81.5K",
    );
    expect(lines).toContain(
      "  Turn turn-1: Input (uncached) 1K · Out 20 · Reasoning (within output) 4 · Cached unavailable · Σ 1K",
    );
    expect(lines).toContain("Ran 2 agents:");
    expect(lines).toContain(
      "  1 working · 0 waiting · 1 idle · 0 failed · Σ 64.4M",
    );
  });

  it("renders the live Claude token rows with partial-history labels", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thr_k3d6qji9a4",
      projectId: "proj-1",
      providerId: "claude-code",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    stubThreadApi({
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
      "v1.threads.:id.spend-summary.$get": vi.fn(async () => ({
        historyComplete: false,
        providerId: "claude-code",
        total: {
          inputTokens: 6_442,
          cachedInputTokens: 686_719_425,
          outputTokens: 1_809_971,
          reasoningOutputTokens: 0,
          totalTokens: 688_535_838,
        },
        turns: [
          {
            turnId: "da385f7e5d-t1",
            model: null,
            inputTokens: 30,
            cachedInputTokens: 2_843_776,
            outputTokens: 6_149,
            reasoningOutputTokens: null,
            totalTokens: 2_849_955,
          },
          {
            turnId: "da385f7e5d-t2",
            model: null,
            inputTokens: 8,
            cachedInputTokens: 788_012,
            outputTokens: 831,
            reasoningOutputTokens: null,
            totalTokens: 788_851,
          },
        ],
      })),
    });

    await runCommand(["thread", "show", thread.id], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Thread: Input (uncached) ≥ 6.4K (partial history) · Out ≥ 1.8M (partial history) · Reasoning included in output · Cached ≥ 686.7M (partial history) · Σ ≥ 688.5M (partial history)",
    );
    expect(collectLogLines(vi.mocked(console.log)).join("\n")).toMatch(
      /Turn da385f7e5d-t2: Input \(uncached\) 8 · Out 831 · Reasoning included in output · Cached 788K · Σ 788\.9K/,
    );
  });

  it("keeps thread show available when spend summary routes fail", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-spend-unavailable",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    stubThreadApi({
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
      "v1.threads.:id.spend-summary.$get": vi.fn(async () => {
        throw new Error("spend summary unavailable");
      }),
      "v1.threads.:id.child-summary.$get": vi.fn(async () => {
        throw new Error("child summary unavailable");
      }),
    });

    await runCommand(["thread", "show", thread.id], register);

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain("Token usage: unavailable");
    expect(lines).not.toContain("Ran 0 agents:");
    expect(lines.some((line) => line.includes("Status: idle"))).toBe(true);
  });

  it("bb thread show --json includes pull request details", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-json-show-pr",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-json-show-pr",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-json-show-pr",
      projectId: "proj-1",
      hostId: "host-1",
      createdAt: 1,
      updatedAt: 2,
    });
    const pullRequest = makePullRequest();
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    stubPullRequestRpc("env-json-show-pr", {
      outcome: "available",
      pullRequest,
    });
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(
      ["thread", "show", "thread-json-show-pr", "--json"],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual({
      thread,
      executionOptions: null,
      environment: {
        ...environment,
        pullRequest: {
          status: "available",
          pullRequest,
        },
      },
      workEnvironments: [],
      pendingTodos: null,
      execution: null,
      childSummary: {
        children: [],
        failed: 0,
        idle: 0,
        nonDeletedChildCount: 0,
        totalTokens: 0,
        unarchivedDescendantCount: 0,
        waiting: 0,
        working: 0,
      },
      spendSummary: {
        historyComplete: false,
        providerId: "codex",
        total: {
          cachedInputTokens: null,
          inputTokens: null,
          outputTokens: null,
          reasoningOutputTokens: null,
          totalTokens: null,
        },
        turns: [],
      },
    });
  });

  it("bb thread show --json prints the thread in status payload format", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-json-show",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const headStateGet = fixtures.makeEmptyHeadStateGetMock();
    stubThreadApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.head-state.$get": headStateGet,
      "v1.threads.:id.default-execution-options.$get":
        fixtures.makeDefaultExecutionOptionsGetMock(),
    });

    await runCommand(
      ["thread", "show", "thread-json-show", "--json"],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual({
      thread,
      executionOptions: null,
      environment: null,
      workEnvironments: [],
      pendingTodos: null,
      execution: null,
      childSummary: {
        children: [],
        failed: 0,
        idle: 0,
        nonDeletedChildCount: 0,
        totalTokens: 0,
        unarchivedDescendantCount: 0,
        waiting: 0,
        working: 0,
      },
      spendSummary: {
        historyComplete: false,
        providerId: "codex",
        total: {
          cachedInputTokens: null,
          inputTokens: null,
          outputTokens: null,
          reasoningOutputTokens: null,
          totalTokens: null,
        },
        turns: [],
      },
    });
  });

  it("shows native session state instead of (no turn yet) for a native thread", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thr-native-show",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    stubThreadApi({
      "v1.threads.:id.$get": async () => thread,
      "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
      "v1.threads.:id.execution-profile.$get": async () => ({
        nextTurn: null,
        overrides: { model: null, reasoningLevel: null },
        lastRequested: null,
        executed: null,
      }),
      "v1.threads.:id.native-terminal.$get": async () => ({
        threadId: thread.id,
        providerId: "codex",
        displayName: "Codex",
        model: "gpt-5.4",
        nativeSessionId: "sess_native_123",
        canReturnToChat: false,
        terminal: {
          id: "term_native_1",
          threadId: thread.id,
          environmentId: null,
          hostId: "host_1",
          title: "Codex",
          initialCwd: "/tmp",
          cols: 120,
          rows: 36,
          status: "running",
          exitCode: null,
          closeReason: null,
          createdAt: 1,
          updatedAt: 2,
          lastUserInputAt: null,
        },
      }),
    });

    await runCommand(["thread", "show", thread.id], register);
    const output = collectLogLines(vi.mocked(console.log)).join("\n");

    expect(output).not.toContain("(no turn yet)");
    expect(output).toContain("Native session:");
    expect(output).toContain("Provider: Codex (codex)");
    expect(output).toContain("Model:    gpt-5.4");
    expect(output).toContain("Session:  sess_native_123");
    expect(output).toContain("Terminal: term_native_1 (running)");
  });

  it("keeps bb thread status as an alias for showing a thread", async () => {
    const thread = fixtures.makeThreadResponse({
      id: "thread-status-show-alias",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    stubThreadApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
    });

    await runCommand(["thread", "status", thread.id, "--json"], register);

    expect(get).toHaveBeenCalledWith({ param: { id: thread.id } });
  });
});
