import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  getPullRequestByUrl,
  prepareCurrentBranchRead,
  prepareUrlRead,
  readPullRequests,
} from "./git-host.js";
import { installFakeGh, makeTempDir } from "../test/fake-gh.js";

function raw(number: number) {
  return {
    number,
    title: `PR ${number}`,
    state: "OPEN",
    url: `https://github.com/acme/bb/pull/${number}`,
    isDraft: false,
    autoMergeRequest: null,
    isInMergeQueue: false,
    baseRefName: "main",
    headRefName: `pr-${number}`,
    headRefOid: "a".repeat(40),
    updatedAt: "2026-10-22T00:00:00Z",
    reviewDecision: null,
    reviewRequests: { totalCount: 0 },
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    context: "build",
                    state: "SUCCESS",
                    targetUrl: null,
                    createdAt: "2026-10-22T00:00:00Z",
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      ],
    },
  };
}
afterEach(() => vi.unstubAllEnvs());

async function installRateLimitedGh() {
  const binPath = await makeTempDir("bb-rate-limited-gh-");
  const logPath = join(binPath, "calls.log");
  await writeFile(logPath, "");
  await writeFile(
    join(binPath, process.platform === "win32" ? "gh.cmd" : "gh"),
    process.platform === "win32"
      ? '@echo off\r\n>>"%TEST_GH_LOG%" echo called\r\nif not "%~1"=="api" exit /b 2\r\nif not "%~2"=="graphql" exit /b 2\r\n>&2 echo API rate limit exceeded\r\nexit /b 1\r\n'
      : '#!/bin/sh\nprintf "called\\n" >> "$TEST_GH_LOG"\n[ "$1" = api ] && [ "$2" = graphql ] || exit 2\nprintf "API rate limit exceeded\\n" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  vi.stubEnv("GH_CONFIG_DIR", binPath);
  vi.stubEnv("TEST_GH_LOG", logPath);
  vi.stubEnv("PATH", `${binPath}${delimiter}${process.env.PATH ?? ""}`);
  return async () =>
    (await readFile(logPath, "utf8")).split("\n").filter(Boolean).length;
}

function withChecks(
  number: number,
  nodes: object[],
  endCursor: string | null = null,
) {
  return {
    ...raw(number),
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes,
                pageInfo: { hasNextPage: endCursor !== null, endCursor },
              },
            },
          },
        },
      ],
    },
  };
}

function ciJob(
  name: string,
  conclusion: string,
  runNumber: number,
  event = "pull_request",
) {
  return {
    name,
    status: "COMPLETED",
    conclusion,
    detailsUrl: null,
    startedAt: "2026-11-04T04:52:33Z",
    checkSuite: {
      workflowRun: { runNumber, event, workflow: { databaseId: 240828233 } },
    },
  };
}

describe("host GraphQL batching", () => {
  it("rejects unconfigured hosts before invoking gh with inherited credentials", async () => {
    const gh = await installFakeGh({ "api graphql": { stdout: "{}" } });
    const cwd = await makeTempDir("bb-pr-unconfigured-host-");
    vi.stubEnv("GH_HOST", undefined);
    vi.stubEnv("GH_ENTERPRISE_TOKEN", "must-not-be-forwarded");

    await expect(
      getPullRequestByUrl("https://attacker.example/acme/bb/pull/1", cwd),
    ).resolves.toMatchObject({
      outcome: "unavailable",
      message: "GitHub host attacker.example is not configured in GitHub CLI",
    });
    expect(await gh.readCalls()).toEqual([]);
  });

  it("allows an enterprise host explicitly present in the GitHub CLI profile", async () => {
    const enterpriseUrl = "https://ghe.example/acme/bb/pull/5";
    const enterprisePr = { ...raw(5), url: enterpriseUrl };
    const gh = await installFakeGh({
      "api graphql": {
        stdout: JSON.stringify({ data: { p0: enterprisePr } }),
      },
    });
    const cwd = await makeTempDir("bb-pr-configured-host-");
    await writeFile(
      join(process.env.GH_CONFIG_DIR!, "hosts.yml"),
      "ghe.example:\n    user: enterprise-user\n",
    );

    await expect(
      getPullRequestByUrl(enterpriseUrl, cwd),
    ).resolves.toMatchObject({
      outcome: "found",
      pullRequest: { url: enterpriseUrl },
    });
    expect(await gh.readCalls()).toHaveLength(1);
    expect(await gh.readCalls()).toEqual([
      expect.arrayContaining(["--hostname", "ghe.example"]),
    ]);
  });

  it("reads a *.ghe.com tenant configured via GH_HOST with GH_TOKEN", async () => {
    const url = "https://acme.ghe.com/acme/bb/pull/6";
    const gh = await installFakeGh({
      "api graphql": {
        stdout: JSON.stringify({ data: { p0: { ...raw(6), url } } }),
      },
    });
    const cwd = await makeTempDir("bb-pr-ghe-com-host-");
    vi.stubEnv("GH_HOST", "acme.ghe.com");
    vi.stubEnv("GH_TOKEN", "tenant-token");

    await expect(getPullRequestByUrl(url, cwd)).resolves.toMatchObject({
      outcome: "found",
    });
    expect(await gh.readCalls()).toEqual([
      expect.arrayContaining(["--hostname", "acme.ghe.com"]),
    ]);
  });

  it("reads a *.ghe.com tenant configured in hosts.yml with GH_TOKEN", async () => {
    const url = "https://acme.ghe.com/acme/bb/pull/10";
    const gh = await installFakeGh({
      "api graphql": {
        stdout: JSON.stringify({ data: { p0: { ...raw(10), url } } }),
      },
    });
    const cwd = await makeTempDir("bb-pr-ghe-com-yml-");
    vi.stubEnv("GH_HOST", undefined);
    vi.stubEnv("GH_TOKEN", "tenant-token");
    await writeFile(
      join(process.env.GH_CONFIG_DIR!, "hosts.yml"),
      "acme.ghe.com:\n    user: tenant-user\n",
    );

    await expect(getPullRequestByUrl(url, cwd)).resolves.toMatchObject({
      outcome: "found",
    });
    expect(await gh.readCalls()).toHaveLength(1);
  });

  it("gives an unconfigured *.ghe.com host no gh call and no token", async () => {
    const gh = await installFakeGh({ "api graphql": { stdout: "{}" } });
    const cwd = await makeTempDir("bb-pr-evil-ghe-com-");
    vi.stubEnv("GH_HOST", undefined);
    vi.stubEnv("GH_TOKEN", "must-not-be-forwarded");

    await expect(
      getPullRequestByUrl("https://evil.ghe.com/acme/bb/pull/1", cwd),
    ).resolves.toMatchObject({
      outcome: "unavailable",
      message: "GitHub host evil.ghe.com is not configured in GitHub CLI",
    });
    expect(await gh.readCalls()).toEqual([]);
  });

  it("gives GH_ENTERPRISE_TOKEN no gh call when GH_HOST is unset", async () => {
    const gh = await installFakeGh({ "api graphql": { stdout: "{}" } });
    const cwd = await makeTempDir("bb-pr-ghe-token-nohost-");
    vi.stubEnv("GH_HOST", undefined);
    vi.stubEnv("GH_ENTERPRISE_TOKEN", "must-not-be-forwarded");

    await expect(
      getPullRequestByUrl("https://ghe.example/acme/bb/pull/1", cwd),
    ).resolves.toMatchObject({ outcome: "unavailable" });
    expect(await gh.readCalls()).toEqual([]);
  });

  it("reads enterprise PRs for the GH_HOST host using only GH_ENTERPRISE_TOKEN", async () => {
    const url = "https://ghe.example/acme/bb/pull/7";
    const gh = await installFakeGh({
      "api graphql": {
        stdout: JSON.stringify({ data: { p0: { ...raw(7), url } } }),
      },
    });
    const cwd = await makeTempDir("bb-pr-ghe-token-");
    vi.stubEnv("GH_HOST", "ghe.example");
    vi.stubEnv("GH_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("GH_ENTERPRISE_TOKEN", "enterprise-token");

    await expect(getPullRequestByUrl(url, cwd)).resolves.toMatchObject({
      outcome: "found",
    });
    expect(await gh.readCalls()).toHaveLength(1);
  });

  it("reads enterprise PRs on a configured host with a port", async () => {
    const url = "https://ghe.example:8443/acme/bb/pull/8";
    const gh = await installFakeGh({
      "api graphql": {
        stdout: JSON.stringify({ data: { p0: { ...raw(8), url } } }),
      },
    });
    const cwd = await makeTempDir("bb-pr-ghe-port-");
    await writeFile(
      join(process.env.GH_CONFIG_DIR!, "hosts.yml"),
      "ghe.example:8443:\n    user: enterprise-user\n",
    );

    await expect(getPullRequestByUrl(url, cwd)).resolves.toMatchObject({
      outcome: "found",
    });
    expect(await gh.readCalls()).toEqual([
      expect.arrayContaining(["--hostname", "ghe.example:8443"]),
    ]);
  });

  it("reads enterprise PRs on a GH_HOST host with a port", async () => {
    const url = "https://ghe.example:8443/acme/bb/pull/9";
    const gh = await installFakeGh({
      "api graphql": {
        stdout: JSON.stringify({ data: { p0: { ...raw(9), url } } }),
      },
    });
    const cwd = await makeTempDir("bb-pr-ghe-host-port-");
    vi.stubEnv("GH_HOST", "ghe.example:8443");

    await expect(getPullRequestByUrl(url, cwd)).resolves.toMatchObject({
      outcome: "found",
    });
    expect(await gh.readCalls()).toHaveLength(1);
  });

  it("never invokes gh with any token for hosts that are not configured", async () => {
    const gh = await installFakeGh({ "api graphql": { stdout: "{}" } });
    const cwd = await makeTempDir("bb-pr-unconfigured-tokens-");
    vi.stubEnv("GH_HOST", "ghe.example:8443");
    vi.stubEnv("GH_TOKEN", "must-not-be-forwarded");
    vi.stubEnv("GITHUB_TOKEN", "must-not-be-forwarded");
    vi.stubEnv("GH_ENTERPRISE_TOKEN", "must-not-be-forwarded");
    vi.stubEnv("GITHUB_ENTERPRISE_TOKEN", "must-not-be-forwarded");
    await writeFile(
      join(process.env.GH_CONFIG_DIR!, "hosts.yml"),
      "ghe.example:8443:\n    user: enterprise-user\n",
    );

    for (const url of [
      "https://attacker.example/acme/bb/pull/1",
      "https://attacker.example:8443/acme/bb/pull/1",
      "https://ghe.example/acme/bb/pull/1",
      "https://ghe.example:9999/acme/bb/pull/1",
      "https://evilghe.com/acme/bb/pull/1",
      "https://acme.ghe.com.attacker.example/acme/bb/pull/1",
    ])
      await expect(getPullRequestByUrl(url, cwd)).resolves.toMatchObject({
        outcome: "unavailable",
        message: expect.stringContaining("is not configured in GitHub CLI"),
      });
    expect(await gh.readCalls()).toEqual([]);
  });

  it("shares duplicate PR loads and batches distinct PRs without mixing their checks", async () => {
    const gh = await installFakeGh({
      "api graphql": {
        resources: {
          [raw(1).url]: { data: raw(1) },
          [raw(2).url]: {
            data: {
              ...raw(2),
              isInMergeQueue: true,
              autoMergeRequest: { enabledAt: "2026-10-22T00:00:00Z" },
            },
          },
        },
      },
    });
    const cwd = await makeTempDir("bb-pr-batch-");
    const [first, duplicate, second] = await Promise.all([
      getPullRequestByUrl(raw(1).url, cwd),
      getPullRequestByUrl(raw(1).url, cwd),
      getPullRequestByUrl(raw(2).url, cwd),
    ]);
    expect(first).toEqual(duplicate);
    expect(first).toMatchObject({
      outcome: "found",
      pullRequest: {
        number: 1,
        headRefOid: "a".repeat(40),
        checks: [{ name: "build", conclusion: "success" }],
      },
    });
    expect(second).toMatchObject({
      outcome: "found",
      pullRequest: { number: 2, autoMerge: true, inMergeQueue: true },
    });
    expect(await gh.readCalls()).toHaveLength(1);
  });

  it("separates credentials and pauses only the credential that hit a rate limit", async () => {
    const readCallCount = await installRateLimitedGh();
    const cwd = await makeTempDir("bb-pr-rate-");
    vi.stubEnv("GH_TOKEN", "credential-one");
    await expect(getPullRequestByUrl(raw(1).url, cwd)).resolves.toMatchObject({
      outcome: "unavailable",
    });
    await expect(getPullRequestByUrl(raw(2).url, cwd)).resolves.toMatchObject({
      outcome: "unavailable",
      message: expect.stringContaining("rate limit"),
    });
    expect(await readCallCount()).toBe(1);
    vi.stubEnv("GH_TOKEN", "credential-two");
    await getPullRequestByUrl(raw(1).url, cwd);
    expect(await readCallCount()).toBe(2);
  });

  it("releases a gh profile's rate-limit pause after its active account changes", async () => {
    const readCallCount = await installRateLimitedGh();
    vi.stubEnv("GH_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", undefined);
    const cwd = await makeTempDir("bb-pr-account-");
    await getPullRequestByUrl(raw(1).url, cwd);
    await getPullRequestByUrl(raw(2).url, cwd);
    expect(await readCallCount()).toBe(1);
    await writeFile(
      join(process.env.GH_CONFIG_DIR!, "hosts.yml"),
      "github.com:\n    user: another-account\n",
    );
    await getPullRequestByUrl(raw(2).url, cwd);
    expect(await readCallCount()).toBe(2);
  });

  it.each([
    [1, 2],
    [2, 1],
  ])(
    "keeps successful aliases when gh exits with a partial GraphQL error (%i then %i; test-change-reason: the fork submits prepared host views as one batch)",
    async (firstNumber, secondNumber) => {
      const gh = await installFakeGh({
        "api graphql": {
          resources: {
            [raw(1).url]: { data: raw(1) },
            [raw(2).url]: {
              data: null,
              error: "Could not resolve pull request",
            },
          },
        },
      });
      const cwd = await makeTempDir("bb-pr-partial-");
      const results = await readPullRequests([
        prepareUrlRead(raw(firstNumber).url, cwd),
        prepareUrlRead(raw(secondNumber).url, cwd),
      ]);
      const first = results[firstNumber === 1 ? 0 : 1];
      const second = results[firstNumber === 2 ? 0 : 1];
      expect(first).toMatchObject({
        outcome: "found",
        pullRequest: { number: 1 },
      });
      expect(second).toMatchObject({ outcome: "unavailable" });
      expect(await gh.readCalls()).toHaveLength(1);
    },
  );

  it("reads PRs without merge-queue state from a server that lacks the field", async () => {
    const { isInMergeQueue: _, ...withoutQueue } = raw(3);
    const gh = await installFakeGh({
      "api graphql": {
        resources: {
          [raw(3).url]: { data: withoutQueue },
          [raw(4).url]: {
            data: { ...withoutQueue, number: 4, url: raw(4).url },
          },
        },
        whenQueryIncludes: {
          text: "isInMergeQueue",
          response: {
            exit: 1,
            stdout: JSON.stringify({
              errors: [
                {
                  message:
                    "Field 'isInMergeQueue' doesn't exist on type 'PullRequest'",
                },
              ],
            }),
          },
        },
      },
    });
    const cwd = await makeTempDir("bb-pr-ghes-");
    await expect(getPullRequestByUrl(raw(3).url, cwd)).resolves.toMatchObject({
      outcome: "found",
      pullRequest: { number: 3, inMergeQueue: null },
    });
    await getPullRequestByUrl(raw(4).url, cwd);
    const queries = await gh.readQueries();
    expect(queries).toHaveLength(3);
    expect(queries[2]).not.toContain("isInMergeQueue");
  });

  it("caps each document at 25 PR URLs", async () => {
    const gh = await installFakeGh({
      "api graphql": {
        resources: Object.fromEntries(
          Array.from({ length: 26 }, (_, index) => {
            const pr = raw(index + 1);
            return [pr.url, { data: pr }];
          }),
        ),
      },
    });
    const cwd = await makeTempDir("bb-pr-cap-");
    const results = await Promise.all(
      Array.from({ length: 26 }, (_, index) =>
        getPullRequestByUrl(raw(index + 1).url, cwd),
      ),
    );
    expect(results.every((result) => result.outcome === "found")).toBe(true);
    expect(results).toEqual(
      Array.from({ length: 26 }, (_, index) =>
        expect.objectContaining({
          outcome: "found",
          pullRequest: expect.objectContaining({ number: index + 1 }),
        }),
      ),
    );
    expect(await gh.readCalls()).toHaveLength(2);
  });

  it("reads 25 branch lookups in one document with details for only each branch's newest PR", async () => {
    const gh = await installFakeGh({
      "api graphql": {
        stdout: JSON.stringify({
          data: Object.fromEntries(
            Array.from({ length: 25 }, (_, index) => [
              `p${index}`,
              {
                defaultBranchRef: { name: "main" },
                pullRequests: { nodes: [] },
              },
            ]),
          ),
        }),
      },
    });
    const cwd = await makeTempDir("bb-pr-branches-");
    const git = promisify(execFile);
    await git("git", ["init", "-q"], { cwd });
    await git(
      "git",
      ["remote", "add", "origin", "https://github.com/acme/bb.git"],
      { cwd },
    );
    const prepared = await prepareCurrentBranchRead({
      cwd,
      localBranch: "bb/branch-0",
      refresh: false,
    });
    if (prepared.kind !== "batched" || prepared.target.kind !== "branch")
      throw new Error("Expected a prepared branch lookup");
    const target = prepared.target;
    const results = await readPullRequests(
      Array.from({ length: 25 }, (_, index) =>
        Promise.resolve({
          ...prepared,
          target: { ...target, branch: `bb/branch-${index}` },
        }),
      ),
    );
    expect(results.every((result) => result.outcome === "none")).toBe(true);
    const queries = await gh.readQueries();
    expect(queries).toHaveLength(1);
    expect(queries[0]!.match(/statusCheckRollup/gu)).toHaveLength(25);
  });

  it("starts reads prepared at different times together, in one document", async () => {
    const gh = await installFakeGh({
      "api graphql": {
        resources: Object.fromEntries(
          [1, 2, 3].map((number) => [raw(number).url, { data: raw(number) }]),
        ),
      },
    });
    const cwd = await makeTempDir("bb-pr-prepared-");
    const later = (delay: number, url: string) =>
      new Promise<void>((resolve) => setTimeout(resolve, delay)).then(() =>
        prepareUrlRead(url, cwd),
      );
    const results = await readPullRequests([
      prepareUrlRead(raw(1).url, cwd),
      later(30, raw(2).url),
      later(60, raw(3).url),
    ]);
    expect(results.map((result) => result.outcome)).toEqual([
      "found",
      "found",
      "found",
    ]);
    expect(await gh.readCalls()).toHaveLength(1);
  });

  it("ignores checks from a workflow run superseded by a newer run of the same workflow and event", async () => {
    const pr = withChecks(5, [
      ciJob("Select CI checks", "CANCELLED", 20437),
      ciJob("Tests (${{ matrix.shard }}, ubuntu-latest)", "CANCELLED", 20437),
      ciJob("Select CI checks", "SUCCESS", 20438),
      ciJob("Tests (packages-build, ubuntu-latest)", "SUCCESS", 20438),
      ciJob("Push build", "FAILURE", 20436, "push"),
      {
        name: "External app",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: null,
        startedAt: "2026-11-04T04:52:33Z",
        checkSuite: { workflowRun: null },
      },
      {
        context: "legacy-status",
        state: "SUCCESS",
        targetUrl: null,
        createdAt: "2026-11-04T04:52:33Z",
      },
    ]);
    await installFakeGh({
      "api graphql": { resources: { [pr.url]: { data: pr } } },
    });
    const result = await getPullRequestByUrl(
      pr.url,
      await makeTempDir("bb-pr-superseded-"),
    );
    expect(result.outcome === "found" && result.pullRequest.checks).toEqual([
      expect.objectContaining({
        name: "Select CI checks",
        conclusion: "success",
      }),
      expect.objectContaining({
        name: "Tests (packages-build, ubuntu-latest)",
        conclusion: "success",
      }),
      expect.objectContaining({ name: "Push build", conclusion: "failure" }),
      expect.objectContaining({ name: "External app" }),
      expect.objectContaining({ name: "legacy-status" }),
    ]);
  });

  it("ignores a superseded workflow run whose newer run is on a later checks page", async () => {
    const firstPage = withChecks(
      6,
      [ciJob("Tests (${{ matrix.shard }}, ubuntu-latest)", "CANCELLED", 20437)],
      "cursor-1",
    );
    const secondPage = withChecks(6, [
      ciJob("Tests (packages-build, ubuntu-latest)", "SUCCESS", 20438),
    ]);
    const gh = await installFakeGh({
      "api graphql": {
        resources: { [firstPage.url]: { data: firstPage } },
        whenQueryIncludes: {
          text: 'after: "cursor-1"',
          response: { resources: { [firstPage.url]: { data: secondPage } } },
        },
      },
    });
    const result = await getPullRequestByUrl(
      firstPage.url,
      await makeTempDir("bb-pr-superseded-pages-"),
    );
    expect(result.outcome === "found" && result.pullRequest.checks).toEqual([
      expect.objectContaining({
        name: "Tests (packages-build, ubuntu-latest)",
        conclusion: "success",
      }),
    ]);
    expect(await gh.readCalls()).toHaveLength(2);
  });
});
