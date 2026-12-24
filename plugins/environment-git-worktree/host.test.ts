import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import {
  cp,
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { experimental_createProcessLifeline } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { FILE_TIMESTAMP_LAG_MS } from "bb-environment-provider-host/remove-directory-tree";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  type TestContext,
  vi,
} from "vitest";
import * as hostGit from "bb-environment-provider-host/git";
import { withGitRefMutationLock } from "bb-environment-provider-host/locks";
import { createWorktreeHostEntry } from "./host.js";
import { worktreeHostContract } from "./contract.js";
import {
  beginCopy,
  fingerprintSource,
  recordCopy,
  type CreatedBy,
} from "./host/created-by.js";
import { copyWorktreeIncludeFiles } from "./host/worktree-include.js";
import { removeWorktree } from "./host/worktree.js";
import { worktreeHolderScopeNotice } from "./host/worktree-preservation.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];
let repositoryTemplate: string;
let clonedRepositoryTemplate: string;

beforeAll(async () => {
  repositoryTemplate = await mkdtemp(join(tmpdir(), "bb-worktree-template-"));
  await git(repositoryTemplate, "init", "--initial-branch=main");
  await writeFile(join(repositoryTemplate, "README.md"), "hello\n");
  await git(repositoryTemplate, "add", ".");
  await git(repositoryTemplate, "commit", "-m", "initial");
  clonedRepositoryTemplate = await mkdtemp(
    join(tmpdir(), "bb-worktree-clone-template-"),
  );
  const sourcePath = join(clonedRepositoryTemplate, "repo");
  const clone = join(clonedRepositoryTemplate, "clone");
  await cp(repositoryTemplate, sourcePath, { recursive: true });
  await git(sourcePath, "branch", "release");
  await git(clonedRepositoryTemplate, "clone", sourcePath, clone);
  await git(clone, "remote", "set-url", "origin", "../repo");
});

afterAll(async () => {
  if (clonedRepositoryTemplate)
    await rm(clonedRepositoryTemplate, { recursive: true, force: true });
  if (repositoryTemplate)
    await rm(repositoryTemplate, { recursive: true, force: true });
});
const expectedRemoved = () => {
  const notice = worktreeHolderScopeNotice();
  return { status: "removed", ...(notice === null ? {} : { message: notice }) };
};

it("exposes no uncalled retention or inspection host RPCs", () => {
  const rpcNames = Object.keys(worktreeHostContract);
  expect(rpcNames).not.toContain("proveRetentionAbsent");
  expect(rpcNames).not.toContain("inspect");
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "bb",
      GIT_AUTHOR_EMAIL: "bb@example.com",
      GIT_COMMITTER_NAME: "bb",
      GIT_COMMITTER_EMAIL: "bb@example.com",
    },
  });
  return result.stdout;
}

async function createSourceRepository(
  onTestFinishedOrName?: TestContext["onTestFinished"] | string,
  requestedName = "repo",
): Promise<{
  root: string;
  sourcePath: string;
  dataDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "bb-worktree-plugin-"));
  const repositoryName =
    typeof onTestFinishedOrName === "string"
      ? onTestFinishedOrName
      : requestedName;
  if (typeof onTestFinishedOrName === "function")
    onTestFinishedOrName(() => rm(root, { recursive: true, force: true }));
  else temporaryRoots.push(root);
  const sourcePath = join(root, repositoryName);
  const dataDir = join(root, "plugin-data");
  await mkdir(sourcePath, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await git(sourcePath, "init", "--initial-branch=main");
  await writeFile(join(sourcePath, "README.md"), "hello\n");
  await git(sourcePath, "add", ".");
  await git(sourcePath, "commit", "-m", "initial");
  return { root, sourcePath, dataDir };
}

async function createClonedRepository(
  onTestFinished: TestContext["onTestFinished"],
): Promise<{ root: string; sourcePath: string; clone: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "bb-worktree-plugin-clone-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await cp(clonedRepositoryTemplate, root, { recursive: true });
  await git(join(root, "clone"), "remote", "set-url", "origin", join(root, "repo"));
  const dataDir = join(root, "plugin-data");
  await mkdir(dataDir, { recursive: true });
  return {
    root,
    sourcePath: join(root, "repo"),
    clone: join(root, "clone"),
    dataDir,
  };
}

async function publishToBareRemote(
  root: string,
  sourcePath: string,
  remoteName = "origin",
): Promise<string> {
  const remotePath = join(root, `${remoteName}.git`);
  await git(root, "init", "--bare", "--initial-branch=main", remotePath);
  await git(sourcePath, "remote", "add", remoteName, remotePath);
  await git(sourcePath, "push", remoteName, "main");
  return remotePath;
}

async function createDetachedSingleBranchRepository(): Promise<{
  root: string;
  sourcePath: string;
  dataDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "bb-worktree-plugin-detached-"));
  temporaryRoots.push(root);
  const originPath = join(root, "origin");
  const sourcePath = join(root, "repo");
  const dataDir = join(root, "plugin-data");
  await cp(repositoryTemplate, originPath, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await git(originPath, "tag", "v1.0");
  await git(
    root,
    "clone",
    "--single-branch",
    "--branch",
    "v1.0",
    originPath,
    sourcePath,
  );
  return { root, sourcePath, dataDir };
}

function createHarness(dataDir: string) {
  return experimental_createHostEntryHarness(createWorktreeHostEntry(), {
    experimental_paths: { dataDir, tempDir: join(dataDir, "tmp") },
  });
}

function createInput(args: {
  operationId: string;
  sourcePath: string;
  pathKey: string;
  branchName: string;
}) {
  return {
    ...args,
    baseBranch: { kind: "default" as const },
    branchMode: "reset" as const,
  };
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  return (await git(cwd, "branch", "--list", branch)).trim() !== "";
}

async function branchConfig(cwd: string, branch: string): Promise<string> {
  const result = await execFileAsync(
    "git",
    ["config", "--get-regexp", `^branch\\.${branch.replaceAll("/", "\\/")}\\.`],
    { cwd },
  ).catch(() => ({ stdout: "" }));
  return result.stdout;
}

async function commitIn(cwd: string, file: string): Promise<string> {
  await writeFile(join(cwd, file), `${file}\n`);
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-m", file);
  return (await git(cwd, "rev-parse", "HEAD")).trim();
}

function progressText(harness: ReturnType<typeof createHarness>): string {
  return harness
    .experimental_getSignals()
    .map((event) => event.payload.text)
    .join("\n");
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("worktree host entry", () => {
  it("removes a worktree after a conflicted rebase finishes", async ({
    onTestFinished,
  }) => {
    const { root, sourcePath, dataDir } =
      await createSourceRepository(onTestFinished);
    await publishToBareRemote(root, sourcePath);
    const harness = createHarness(dataDir);
    onTestFinished(() => harness.experimental_dispose());
    const created = await harness.experimental_call(
      "create",
      createInput({
        operationId: "create-rebased",
        sourcePath,
        pathKey: "rebased",
        branchName: "bb/rebased",
      }),
    );
    if (created.status !== "created") throw new Error(created.message);
    await writeFile(join(created.path, "conflict.txt"), "branch\n");
    await git(created.path, "add", ".");
    await git(created.path, "commit", "-m", "branch");
    // test-change-reason: fork preserves worktrees with unpublished HEAD reflog commits
    await git(created.path, "push", "origin", "HEAD:refs/heads/pre-rebase");
    const upstream = (await git(created.path, "rev-parse", "HEAD~1")).trim();
    await git(created.path, "checkout", "-q", "--detach", upstream);
    await writeFile(join(created.path, "conflict.txt"), "upstream\n");
    await git(created.path, "add", ".");
    await git(created.path, "commit", "-m", "upstream");
    const onto = (await git(created.path, "rev-parse", "HEAD")).trim();
    await git(created.path, "checkout", "-q", "bb/rebased");
    await expect(git(created.path, "rebase", onto)).rejects.toThrow();
    await writeFile(join(created.path, "conflict.txt"), "resolved\n");
    await git(created.path, "add", ".");
    await git(created.path, "-c", "core.editor=true", "rebase", "--continue");
    await git(created.path, "push", "origin", "bb/rebased");
    const gitDir = (
      await git(created.path, "rev-parse", "--absolute-git-dir")
    ).trim();
    expect(existsSync(join(gitDir, "REBASE_HEAD"))).toBe(true);

    expect(
      await harness.experimental_call("remove", {
        operationId: "remove-rebased",
        pathKey: "rebased",
        path: created.path,
        ownedBranch: {
          name: "bb/rebased",
          repositoryPath: sourcePath,
          baseBranch: created.baseBranch,
        },
        folderBranches: [],
      }),
    ).toEqual(expectedRemoved());
    expect(existsSync(created.path)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "cancels a create whose base fetch is still running",
    async ({ onTestFinished }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      const clone = join(root, "clone");
      await git(root, "clone", sourcePath, clone);
      const sshPidPath = join(root, "ssh.pid");
      const sshPath = join(root, "hanging-ssh");
      await writeFile(
        sshPath,
        `#!/bin/sh\necho $$ > "${sshPidPath}"\nexec sleep 30\n`,
        { mode: 0o755 },
      );
      await git(clone, "config", "core.sshCommand", sshPath);
      await git(clone, "remote", "set-url", "origin", "ssh://bb.invalid/repo");
      const harness = createHarness(dataDir);
      const controller = new AbortController();
      const created = harness
        .experimental_call(
          "create",
          {
            ...createInput({
              operationId: "cancelled-fetch",
              sourcePath: clone,
              pathKey: "cancelled-fetch",
              branchName: "bb/cancelled-fetch",
            }),
            baseBranch: { kind: "named", name: "main" },
          },
          { signal: controller.signal },
        )
        .catch((error: unknown) => error);
      await expect
        .poll(() => existsSync(sshPidPath), { timeout: 10_000 })
        .toBe(true);
      controller.abort();
      expect(await created).toBeInstanceOf(Error);
      expect(progressText(harness)).not.toContain("Using the last fetched");
      expect(
        existsSync(join(dataDir, "worktrees", "cancelled-fetch", "clone")),
      ).toBe(false);
      await harness.experimental_dispose();
    },
  );

  it.each([
    { existingBranch: false, branchMode: "reset" },
    { existingBranch: false, branchMode: "reuse-existing" },
    { existingBranch: true, branchMode: "reuse-existing" },
  ] as const)(
    "creates with a locked config (existing=$existingBranch, mode=$branchMode)",
    async ({ existingBranch, branchMode }) => {
      const { sourcePath, dataDir } = await createSourceRepository();
      await git(sourcePath, "remote", "add", "origin", sourcePath);
      await git(sourcePath, "fetch", "origin");
      await git(sourcePath, "config", "branch.autoSetupMerge", "always");
      await git(sourcePath, "config", "core.autocrlf", "true");
      const branchName = "bb/config-lock";
      if (existingBranch) {
        await git(
          sourcePath,
          "update-ref",
          "refs/remotes/origin/published",
          "HEAD",
        );
        await git(
          sourcePath,
          "branch",
          "--track",
          branchName,
          "origin/published",
        );
      }
      const configPath = join(sourcePath, ".git", "config");
      const originalConfig = await readFile(configPath, "utf8");
      const lockPath = `${configPath}.lock`;
      await writeFile(lockPath, "another Git writer\n");
      const harness = createHarness(dataDir);
      try {
        const result = await harness.experimental_call("create", {
          ...createInput({
            operationId: "config-lock",
            sourcePath,
            pathKey: "config-lock",
            branchName,
          }),
          branchMode,
          baseBranch: { kind: "named", name: "origin/main" },
        });
        expect(result.status).toBe("created");
        if (result.status !== "created") throw new Error(result.message);
        expect(
          (await readFile(join(result.path, "README.md"), "utf8")).replace(
            /\r\n/gu,
            "\n",
          ),
        ).toBe("hello\n");
        expect(await git(result.path, "rev-parse", "HEAD")).toBe(
          await git(sourcePath, "rev-parse", "origin/main"),
        );
        expect(
          (
            await git(
              result.path,
              "for-each-ref",
              "--format=%(upstream:short)",
              `refs/heads/${branchName}`,
            )
          ).trim(),
        ).toBe(existingBranch ? "origin/published" : "");
        expect(await readFile(lockPath, "utf8")).toBe("another Git writer\n");
        expect(await readFile(configPath, "utf8")).toBe(originalConfig);
      } finally {
        await harness.experimental_dispose();
      }
    },
  );

  it("refuses to reset an existing branch and leaves its commits alone", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const branchName = "bb/earlier-attempt";
    await git(sourcePath, "branch", branchName);
    await git(sourcePath, "checkout", branchName);
    const sha = await commitFile(sourcePath, "earlier.txt");
    await git(sourcePath, "checkout", "-");
    const harness = createHarness(dataDir);
    try {
      const result = await harness.experimental_call(
        "create",
        createInput({
          operationId: "reset-refused",
          sourcePath,
          pathKey: "reset-refused",
          branchName,
        }),
      );

      expect(result).toMatchObject({
        status: "failed",
        message: expect.stringContaining("already exists"),
      });
      expect(
        (await git(sourcePath, "rev-parse", `refs/heads/${branchName}`)).trim(),
      ).toBe(sha);
      expect(existsSync(join(dataDir, "worktrees", "reset-refused"))).toBe(
        false,
      );
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("continues a retry from the earlier attempt's exact tip and leaves that workspace alone", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    try {
      const first = await harness.experimental_call(
        "create",
        createInput({
          operationId: "first",
          sourcePath,
          pathKey: "thr_ret-1",
          branchName: "bb/work-thr_ret",
        }),
      );
      if (first.status !== "created") throw new Error(first.message);
      const tip = await commitFile(first.path, "earlier.txt");
      await writeFile(join(first.path, "scratch.txt"), "uncommitted\n");

      const second = await harness.experimental_call("create", {
        ...createInput({
          operationId: "second",
          sourcePath,
          pathKey: "thr_ret-2",
          branchName: "bb/work-thr_ret.r2",
        }),
        previousAttempt: { threadId: "thr_ret", attempt: 2 },
      });

      expect(second.status).toBe("created");
      if (second.status !== "created") throw new Error(second.message);
      expect((await git(second.path, "rev-parse", "HEAD")).trim()).toBe(tip);
      expect(
        (await git(second.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
      ).toBe("bb/work-thr_ret.r2");
      expect(existsSync(join(second.path, "scratch.txt"))).toBe(false);
      expect(await readFile(join(first.path, "scratch.txt"), "utf8")).toBe(
        "uncommitted\n",
      );
      expect((await git(first.path, "rev-parse", "HEAD")).trim()).toBe(tip);
      expect(progressText(harness)).toContain(
        "Continuing on bb/work-thr_ret.r2",
      );
      expect(progressText(harness)).not.toContain("uncommitted\n");
    } finally {
      await harness.experimental_dispose();
    }
  });

  it.each([
    [
      "two branches could belong to the earlier attempt",
      ["bb/a-thr_amb", "bb/b-thr_amb"],
    ],
  ] as const)(
    "refuses a retry and creates nothing when %s",
    async (_label, branches) => {
      const { sourcePath, dataDir } = await createSourceRepository();
      for (const branch of branches) await git(sourcePath, "branch", branch);
      const harness = createHarness(dataDir);
      try {
        const result = await harness.experimental_call("create", {
          ...createInput({
            operationId: "retry",
            sourcePath,
            pathKey: "thr_amb-2",
            branchName: "bb/work-thr_amb.r2",
          }),
          previousAttempt: { threadId: "thr_amb", attempt: 2 },
        });

        expect(result).toMatchObject({
          status: "failed",
          message: expect.stringMatching(
            /Cannot continue from (the|an) earlier attempt/,
          ),
        });
        expect(
          (
            await git(sourcePath, "branch", "--list", "bb/work-thr_amb.r2")
          ).trim(),
        ).toBe("");
        expect(existsSync(join(dataDir, "worktrees", "thr_amb-2"))).toBe(false);
      } finally {
        await harness.experimental_dispose();
      }
    },
  );

  it("walks back to the latest earlier attempt branch that exists and does not mistake a slug ending in r2 for an attempt branch", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    try {
      const first = await harness.experimental_call(
        "create",
        createInput({
          operationId: "first",
          sourcePath,
          pathKey: "thr_wb-1",
          branchName: "bb/fix-r2-thr_wb",
        }),
      );
      if (first.status !== "created") throw new Error(first.message);
      const tip = await commitFile(first.path, "work.txt");

      const third = await harness.experimental_call("create", {
        ...createInput({
          operationId: "third",
          sourcePath,
          pathKey: "thr_wb-3",
          branchName: "bb/fix-r2-thr_wb.r3",
        }),
        previousAttempt: { threadId: "thr_wb", attempt: 3 },
      });

      expect(third.status).toBe("created");
      if (third.status !== "created") throw new Error(third.message);
      expect((await git(third.path, "rev-parse", "HEAD")).trim()).toBe(tip);
      expect(progressText(harness)).toContain("from bb/fix-r2-thr_wb at");
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("refuses a retry when the earlier workspace is detached from its branch, naming it and leaving it alone", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    try {
      const first = await harness.experimental_call(
        "create",
        createInput({
          operationId: "first",
          sourcePath,
          pathKey: "thr_dt-1",
          branchName: "bb/work-thr_dt",
        }),
      );
      if (first.status !== "created") throw new Error(first.message);
      await commitFile(first.path, "work.txt");
      await git(first.path, "checkout", "--detach");
      const detachedWork = await commitFile(first.path, "later.txt");

      const second = await harness.experimental_call("create", {
        ...createInput({
          operationId: "second",
          sourcePath,
          pathKey: "thr_dt-2",
          branchName: "bb/work-thr_dt.r2",
        }),
        previousAttempt: { threadId: "thr_dt", attempt: 2 },
      });

      expect(second).toMatchObject({
        status: "failed",
        message: expect.stringContaining("detached"),
        kept: { kind: "kept", path: first.path },
      });
      expect(
        (await git(sourcePath, "branch", "--list", "bb/work-thr_dt.r2")).trim(),
      ).toBe("");
      expect((await git(first.path, "rev-parse", "HEAD")).trim()).toBe(
        detachedWork,
      );
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("starts a retry from the base branch and says nothing could be lost when no earlier attempt left a branch or a workspace folder", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    try {
      const result = await harness.experimental_call("create", {
        ...createInput({
          operationId: "fresh-retry",
          sourcePath,
          pathKey: "thr_none-2",
          branchName: "bb/work-thr_none.r2",
        }),
        previousAttempt: { threadId: "thr_none", attempt: 2 },
      });

      expect(result.status).toBe("created");
      expect(progressText(harness)).toContain(
        "nothing from an earlier attempt could be lost",
      );
    } finally {
      await harness.experimental_dispose();
    }
  });

  it.each([
    [
      "a workspace folder without a branch",
      async (_sourcePath: string, dataDir: string) => {
        await mkdir(join(dataDir, "worktrees", "thr_left-1", "repo"), {
          recursive: true,
        });
        return "the workspace at";
      },
    ],
  ] as const)(
    "refuses a branchless retry and names the blocker when %s remains",
    async (_label, leave) => {
      const { sourcePath, dataDir } = await createSourceRepository();
      const blocker = await leave(sourcePath, dataDir);
      const harness = createHarness(dataDir);
      try {
        const result = await harness.experimental_call("create", {
          ...createInput({
            operationId: "blocked-retry",
            sourcePath,
            pathKey: "thr_left-2",
            branchName: "bb/work-thr_left.r2",
          }),
          previousAttempt: { threadId: "thr_left", attempt: 2 },
        });

        expect(result).toMatchObject({
          status: "failed",
          message: expect.stringContaining(blocker),
        });
        expect(
          (
            await git(sourcePath, "branch", "--list", "bb/work-thr_left.r2")
          ).trim(),
        ).toBe("");
      } finally {
        await harness.experimental_dispose();
      }
    },
  );

  it("refuses to replace a target path that already exists", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const target = join(dataDir, "worktrees", "occupied", basename(sourcePath));
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "mine.txt"), "keep me\n");
    const harness = createHarness(dataDir);
    try {
      const result = await harness.experimental_call(
        "create",
        createInput({
          operationId: "occupied",
          sourcePath,
          pathKey: "occupied",
          branchName: "bb/occupied",
        }),
      );

      expect(result).toMatchObject({
        status: "failed",
        message: expect.stringContaining("left alone"),
        kept: { kind: "kept", path: target },
      });
      expect(await readFile(join(target, "mine.txt"), "utf8")).toBe(
        "keep me\n",
      );
    } finally {
      await harness.experimental_dispose();
    }
  });

  it("resolves adoption paths with trailing slashes and symlink aliases", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    const worktreePath = join(root, "feature");
    await git(sourcePath, "worktree", "add", "-b", "feature", worktreePath);
    const canonicalPath = await realpath(worktreePath);
    const aliasPath = join(root, "feature-alias");
    await symlink(worktreePath, aliasPath, "junction");
    const harness = createHarness(dataDir);

    for (const path of [canonicalPath, `${canonicalPath}/`, aliasPath]) {
      expect(
        await harness.experimental_call("resolveExistingWorktree", {
          sourcePath,
          path,
        }),
      ).toEqual({ status: "resolved", path: canonicalPath, branch: "feature" });
    }
  });

  it("refuses adoption aliases of the main checkout and managed worktrees", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    const worktreePath = join(dataDir, "worktrees", "managed");
    await git(sourcePath, "worktree", "add", "-b", "managed", worktreePath);
    const dataAlias = join(root, "data-alias");
    await symlink(dataDir, dataAlias, "junction");
    const harness = createHarness(dataAlias);

    expect(
      await harness.experimental_call("listWorktrees", { sourcePath }),
    ).toEqual({ worktrees: [] });
    for (const [index, target] of [sourcePath, worktreePath].entries()) {
      const aliasPath = join(root, `alias-${index}`);
      await symlink(target, aliasPath, "junction");
      expect(
        await harness.experimental_call("resolveExistingWorktree", {
          sourcePath,
          path: aliasPath,
        }),
      ).toMatchObject({ status: "failed" });
    }
  });

  it("preserves adoption failures for missing and prunable worktrees", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    const worktreePath = join(root, "feature");
    await git(sourcePath, "worktree", "add", "-b", "feature", worktreePath);
    const canonicalPath = await realpath(worktreePath);
    await rm(worktreePath, { recursive: true });
    const harness = createHarness(dataDir);

    expect(
      await harness.experimental_call("resolveExistingWorktree", {
        sourcePath,
        path: `${canonicalPath}/`,
      }),
    ).toMatchObject({
      status: "failed",
      message: expect.stringContaining("prunable worktree"),
    });
    expect(
      await harness.experimental_call("resolveExistingWorktree", {
        sourcePath,
        path: join(root, "missing"),
      }),
    ).toMatchObject({
      status: "failed",
      message: expect.stringContaining("not a worktree"),
    });
  });

  it("resolves the default label from the same refs used for creation", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    expect(
      await harness.experimental_call("defaultBaseBranch", { sourcePath }),
    ).toEqual({ branch: "main" });
    await git(sourcePath, "update-ref", "refs/remotes/origin/main", "HEAD");
    await git(
      sourcePath,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    expect(
      await harness.experimental_call("defaultBaseBranch", { sourcePath }),
    ).toEqual({ branch: "origin/main" });
    await writeFile(join(sourcePath, "README.md"), "ahead");
    await git(sourcePath, "commit", "-am", "local ahead");
    expect(
      await harness.experimental_call("defaultBaseBranch", { sourcePath }),
    ).toEqual({ branch: "main" });
  });

  it.each([
    ["spaces", "Repo With Space", "Repo-With-Space-7373994537587106"],
    ["CJK", "資料庫", "repo-1b2c8c90d27707c4"],
    ["NFC", "café", "cafe-850f7dc43910ff89"],
    ["NFD", "cafe\u0301", "cafe-81ef060bcd98adc7"],
    ["punctuation only", "!!!", "repo-e84c538e7fe25073"],
  ])(
    "creates and discovers cleanup paths for repository names with %s",
    async (_label, repositoryName, expectedLeaf) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(repositoryName);
      await publishToBareRemote(root, sourcePath);
      const harness = createHarness(dataDir);
      const pathKey = "special-name";
      const result = await harness.experimental_call(
        "create",
        createInput({
          operationId: "create-special",
          sourcePath,
          pathKey,
          branchName: "bb/special-name",
        }),
      );
      expect(result).toMatchObject({
        status: "created",
        path: join(dataDir, "worktrees", pathKey, expectedLeaf),
      });
      if (result.status !== "created") throw new Error(result.message);
      expect(existsSync(join(result.path, "README.md"))).toBe(true);
      await delay(FILE_TIMESTAMP_LAG_MS + 50);
      expect(
        await harness.experimental_call("remove", {
          operationId: "remove-special",
          pathKey,
          path: null,
          ownedBranch: null,
          folderBranches: [],
        }),
      ).toEqual(expectedRemoved());
      expect(existsSync(join(dataDir, "worktrees", pathKey))).toBe(false);
      await harness.experimental_dispose();
    },
  );

  it("creates a bounded worktree path for a long repository name", async ({
    skip,
  }) => {
    skip(
      process.platform === "win32",
      "Windows cannot start a process whose working directory is longer than MAX_PATH",
    );
    const repositoryName = "repository".repeat(24);
    const { sourcePath, dataDir } =
      await createSourceRepository(repositoryName);
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call(
      "create",
      createInput({
        operationId: "long-name",
        sourcePath,
        pathKey: "long-name",
        branchName: "bb/long-name",
      }),
    );
    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error(result.message);
    expect(Buffer.byteLength(basename(result.path), "utf8")).toBe(200);
    expect(basename(result.path)).toMatch(/-[a-f0-9]{16}$/u);
    expect(existsSync(join(result.path, "README.md"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("provisions the same specially named repository concurrently", async () => {
    const { sourcePath, dataDir } =
      await createSourceRepository("Concurrent Repo");
    const harness = createHarness(dataDir);
    const [first, second] = await Promise.all([
      harness.experimental_call(
        "create",
        createInput({
          operationId: "concurrent-first",
          sourcePath,
          pathKey: "concurrent-1",
          branchName: "bb/concurrent-1",
        }),
      ),
      harness.experimental_call(
        "create",
        createInput({
          operationId: "concurrent-second",
          sourcePath,
          pathKey: "concurrent-2",
          branchName: "bb/concurrent-2",
        }),
      ),
    ]);
    expect(first.status).toBe("created");
    expect(second.status).toBe("created");
    if (first.status !== "created") throw new Error(first.message);
    if (second.status !== "created") throw new Error(second.message);
    expect(first.path).not.toBe(second.path);
    expect(basename(first.path)).toBe(basename(second.path));
    expect(existsSync(join(first.path, "README.md"))).toBe(true);
    expect(existsSync(join(second.path, "README.md"))).toBe(true);
    await harness.experimental_dispose();
  });

  it.skipIf(process.platform === "win32")(
    "settles a cancelled create promptly when Git's children are still running",
    { concurrent: false },
    async ({ onTestFinished }) => {
      const { root, sourcePath, dataDir } = await createSourceRepository();
      const lifeline = await experimental_createProcessLifeline();
      onTestFinished(() => lifeline.close());
      const hookPidPath = join(root, "hook.pid");
      const hookPath = join(sourcePath, ".git", "hooks", "post-checkout");
      await writeFile(
        hookPath,
        `#!/bin/sh\nexec "${process.execPath}" -e '${lifeline.holdSource("hook")}setInterval(() => {}, 1000);'\n`,
        { mode: 0o755 },
      );
      const harness = createHarness(dataDir);
      const controller = new AbortController();
      const created = harness
        .experimental_call(
          "create",
          createInput({
            operationId: "cancelled-create",
            sourcePath,
            pathKey: "cancelled",
            branchName: "bb/cancelled",
          }),
          { signal: controller.signal },
        )
        .catch((error: unknown) => error);
      const [hook] = await lifeline.waitForHolders(1);
      const abortedAt = performance.now();
      controller.abort();
      expect(await created).toBeInstanceOf(Error);
      expect(performance.now() - abortedAt).toBeLessThan(3_000);
      await hook?.exited;
      expect(hook?.alive()).toBe(false);
      await harness.experimental_dispose();
    },
  );

  it("creates a worktree on a named base under the path-key directory", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    await git(sourcePath, "branch", "release");
    await git(sourcePath, "checkout", "release");
    await writeFile(join(sourcePath, "release.txt"), "release\n");
    await git(sourcePath, "add", ".");
    await git(sourcePath, "commit", "-m", "release only");
    await git(sourcePath, "checkout", "main");
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("create", {
      operationId: "named",
      sourcePath,
      pathKey: "thr_1",
      branchName: "bb/named-thr_1",
      baseBranch: { kind: "named", name: "release" },
      branchMode: "reset",
    });
    expect(result).toMatchObject({
      status: "created",
      path: join(dataDir, "worktrees", "thr_1", "repo"),
      baseBranch: "release",
    });
    if (result.status !== "created") throw new Error(result.message);
    expect(existsSync(join(result.path, "release.txt"))).toBe(true);
    expect(
      (await git(result.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
    ).toBe("bb/named-thr_1");
    await harness.experimental_dispose();
  });

  it("uses a fetched remote named branch when the local branch is behind", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    const remotePath = await publishToBareRemote(root, sourcePath);
    const updaterPath = join(root, "updater");
    await git(root, "clone", remotePath, updaterPath);
    await writeFile(join(updaterPath, "remote-only.txt"), "remote tip\n");
    await git(updaterPath, "add", "remote-only.txt");
    await git(updaterPath, "commit", "-m", "advance remote main");
    await git(updaterPath, "push", "origin", "main");
    await git(sourcePath, "fetch", "origin", "main");

    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("create", {
      operationId: "named-remote-ahead",
      sourcePath,
      pathKey: "named-remote-ahead",
      branchName: "bb/named-remote-ahead",
      baseBranch: { kind: "named", name: "main" },
      branchMode: "reset",
    });
    expect(result).toMatchObject({
      status: "created",
      baseBranch: "origin/main",
    });
    if (result.status !== "created") throw new Error(result.message);
    await expect(
      readFile(join(result.path, "remote-only.txt"), "utf8"),
    ).resolves.toBe("remote tip\n");
    await harness.experimental_dispose();
  });

  it("creates on an explicit base from a detached single-branch checkout", async () => {
    const { sourcePath, dataDir } =
      await createDetachedSingleBranchRepository();
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("create", {
      operationId: "detached",
      sourcePath,
      pathKey: "thr_detached",
      branchName: "bb/detached-thr",
      baseBranch: { kind: "named", name: "v1.0" },
      branchMode: "reset",
    });
    expect(result).toMatchObject({
      status: "created",
      path: join(dataDir, "worktrees", "thr_detached", "repo"),
      baseBranch: "v1.0",
    });
    if (result.status !== "created") throw new Error(result.message);
    expect(existsSync(join(result.path, "README.md"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("re-runs create with the same path key without replacing a valid worktree", async () => {
    const { sourcePath, dataDir } =
      await createSourceRepository("Restartable Repo");
    const input = createInput({
      operationId: "first",
      sourcePath,
      pathKey: "same-path-key",
      branchName: "bb/restart",
    });
    const firstHarness = createHarness(dataDir);
    const first = await firstHarness.experimental_call("create", input);
    if (first.status !== "created") throw new Error(first.message);
    await writeFile(join(first.path, "survives.txt"), "kept\n");
    await firstHarness.experimental_dispose();

    const restartedHarness = createHarness(dataDir);
    const resumed = await restartedHarness.experimental_call("create", {
      ...input,
      operationId: "resumed",
    });
    expect(resumed).toEqual(first);
    expect(existsSync(join(first.path, "survives.txt"))).toBe(true);
    await restartedHarness.experimental_dispose();
  });

  it("creates a detached worktree, names its branch later, and resumes either step", async ({
    onTestFinished,
  }) => {
    const { sourcePath, dataDir } = await createSourceRepository(
      onTestFinished,
      "Named Later",
    );
    const input = {
      ...createInput({
        operationId: "detached",
        sourcePath,
        pathKey: "thr_later",
        branchName: "unused",
      }),
      branchName: null,
    };
    const harness = createHarness(dataDir);
    const created = await harness.experimental_call("create", input);
    if (created.status !== "created") throw new Error(created.message);
    expect(created.ownsBranch).toBe(false);
    expect(
      (await git(created.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
    ).toBe("HEAD");
    await writeFile(join(created.path, "setup-output.txt"), "kept\n");
    expect(await harness.experimental_call("create", input)).toEqual(created);

    const name = {
      operationId: "name",
      sourcePath,
      path: created.path,
      branchName: "bb/named-later-thr_later",
    };
    expect(await harness.experimental_call("nameBranch", name)).toEqual({
      status: "named",
    });
    expect(await harness.experimental_call("nameBranch", name)).toEqual({
      status: "named",
    });
    expect(
      (await git(created.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
    ).toBe("bb/named-later-thr_later");
    expect((await git(created.path, "rev-parse", "HEAD")).trim()).toBe(
      (await git(sourcePath, "rev-parse", "main")).trim(),
    );
    expect(await branchConfig(sourcePath, "bb/named-later-thr_later")).toBe("");
    expect(await harness.experimental_call("create", input)).toEqual(created);
    expect(existsSync(join(created.path, "setup-output.txt"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("completes a recovered worktree without running core setup", async ({
    onTestFinished,
  }) => {
    const { root, sourcePath, dataDir } =
      await createSourceRepository(onTestFinished);
    const setupMarker = join(root, "setup.marker");
    await writeFile(
      join(sourcePath, ".bb-env-setup.sh"),
      `#!/usr/bin/env bash\necho resumed > ${setupMarker}\n`,
    );
    await git(sourcePath, "add", ".");
    await git(sourcePath, "commit", "-m", "add setup script");
    const pathKey = "interrupted";
    const branchName = "bb/interrupted";
    const targetPath = join(dataDir, "worktrees", pathKey, "repo");
    await mkdir(join(dataDir, "worktrees", pathKey), { recursive: true });
    await git(
      sourcePath,
      "worktree",
      "add",
      "-B",
      branchName,
      targetPath,
      "main",
    );

    const harness = createHarness(dataDir);
    const resumed = await harness.experimental_call(
      "create",
      createInput({
        operationId: "resume-interrupted",
        sourcePath,
        pathKey,
        branchName,
      }),
    );

    expect(resumed).toMatchObject({ status: "created", path: targetPath });
    expect(existsSync(setupMarker)).toBe(false);
    expect(progressText(harness)).not.toContain("Running .bb-env-setup.sh");
    await harness.experimental_dispose();
  });

  it("refuses to replace a target that is on another branch and leaves it as it was", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    await publishToBareRemote(root, sourcePath);
    const harness = createHarness(dataDir);
    const input = createInput({
      operationId: "first",
      sourcePath,
      pathKey: "replace",
      branchName: "bb/expected",
    });
    const first = await harness.experimental_call("create", input);
    if (first.status !== "created") throw new Error(first.message);
    await git(first.path, "checkout", "-b", "wrong-branch");
    const retried = await harness.experimental_call("create", {
      ...input,
      operationId: "retry",
    });
    expect(retried).toMatchObject({
      status: "failed",
      message: expect.stringContaining("left alone"),
      kept: { kind: "kept", path: first.path },
    });
    expect(
      (await git(first.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
    ).toBe("wrong-branch");
    await harness.experimental_dispose();
  });

  it("leaves setup execution to core", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    await writeFile(
      join(sourcePath, ".bb-env-setup.sh"),
      "#!/usr/bin/env bash\necho setup-line-one\necho setup-line-two\n",
    );
    await git(sourcePath, "add", ".");
    await git(sourcePath, "commit", "-m", "add setup script");
    const harness = createHarness(dataDir);
    expect(
      await harness.experimental_call(
        "create",
        createInput({
          operationId: "setup",
          sourcePath,
          pathKey: "thr_3",
          branchName: "bb/setup-thr_3",
        }),
      ),
    ).toMatchObject({ status: "created" });
    expect(progressText(harness)).not.toContain("Running .bb-env-setup.sh");
    expect(progressText(harness)).not.toContain("setup-line-one");
    expect(progressText(harness)).not.toContain("setup-line-two");
    expect(
      harness
        .experimental_getSignals()
        .every((event) => event.payload.operationId === "setup"),
    ).toBe(true);
    await harness.experimental_dispose();
  });

  it("leaves a dirty earlier attempt alone when it holds the branch", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    const first = await harness.experimental_call(
      "create",
      createInput({
        operationId: "first",
        sourcePath,
        pathKey: "thr_7",
        branchName: "bb/dirty-thr_7",
      }),
    );
    if (first.status !== "created") throw new Error(first.message);
    await writeFile(join(first.path, "notes.txt"), "work in progress\n");
    const retry = await harness.experimental_call(
      "create",
      createInput({
        operationId: "retry",
        sourcePath,
        pathKey: "thr_7-2",
        branchName: "bb/dirty-thr_7",
      }),
    );
    expect(retry).toMatchObject({
      status: "failed",
      message: expect.stringContaining("still checked out"),
    });
    expect(existsSync(join(first.path, "notes.txt"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("leaves teardown to core, defers while a program runs in the workspace without signalling it, and prunes the path-key parent", async ({
    skip,
  }) => {
    skip(
      process.platform === "win32",
      "the holder scan cannot inspect processes on Windows, so the removal always retains",
    );
    const { root, sourcePath, dataDir } = await createSourceRepository();
    await writeFile(
      join(sourcePath, ".bb-env-teardown.sh"),
      `#!/usr/bin/env bash\necho teardown-ran > ${join(root, "teardown.marker")}\necho tearing-down\n`,
    );
    await git(sourcePath, "add", ".");
    await git(sourcePath, "commit", "-m", "add teardown script");
    await publishToBareRemote(root, sourcePath);
    const harness = createHarness(dataDir);
    const created = await harness.experimental_call(
      "create",
      createInput({
        operationId: "create",
        sourcePath,
        pathKey: "thr_6",
        branchName: "bb/teardown-thr_6",
      }),
    );
    if (created.status !== "created") throw new Error(created.message);
    const lingering = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 300_000)"],
      {
        cwd: created.path,
        detached: true,
        stdio: "ignore",
      },
    );
    lingering.unref();
    const deferred = await harness.experimental_call("remove", {
      operationId: "remove-deferred",
      pathKey: "thr_6",
      path: created.path,
      ownedBranch: null,
      folderBranches: [],
    });
    const stillRunning = isPidAlive(lingering.pid ?? 0);
    lingering.kill("SIGKILL");
    await expect
      .poll(() => isPidAlive(lingering.pid ?? 0), { timeout: 10_000 })
      .toBe(false);
    await delay(FILE_TIMESTAMP_LAG_MS + 50);
    const removed = await harness.experimental_call("remove", {
      operationId: "remove",
      pathKey: "thr_6",
      path: created.path,
      ownedBranch: null,
      folderBranches: [],
    });
    expect(deferred).toMatchObject({
      status: "retained",
      message: expect.stringContaining("in use by"),
    });
    expect(stillRunning).toBe(true);
    expect(removed).toEqual(expectedRemoved());
    expect(progressText(harness)).not.toContain("tearing-down");
    expect(existsSync(join(root, "teardown.marker"))).toBe(false);
    expect(existsSync(created.path)).toBe(false);
    expect(await readdir(join(dataDir, "worktrees"))).toEqual([]);
    await harness.experimental_dispose();
  });
  describe("owned branch cleanup (test-change-reason: the fork verifies published work before removing a checkout)", () => {
    async function createOwned(
      sourcePath: string,
      dataDir: string,
      branchName: string,
      storedBaseBranch?: string,
    ) {
      const harness = createHarness(dataDir);
      const created = await harness.experimental_call(
        "create",
        createInput({
          operationId: "create",
          sourcePath,
          pathKey: branchName.replaceAll("/", "-"),
          branchName,
        }),
      );
      if (created.status !== "created") throw new Error(created.message);
      expect(created.ownsBranch).toBe(true);
      const remove = () =>
        harness.experimental_call("remove", {
          operationId: "remove",
          pathKey: branchName.replaceAll("/", "-"),
          path: created.path,
          ownedBranch: {
            name: branchName,
            repositoryPath: sourcePath,
            baseBranch: storedBaseBranch ?? created.baseBranch,
          },
          folderBranches: [],
        });
      const releaseUnpublishedCheckout = async () => {
        const head = (await git(created.path, "rev-parse", "HEAD")).trim();
        const retained = await remove();
        expect(retained).toMatchObject({
          status: "retained",
          message: expect.stringContaining("not reachable from any remote-tracking branch"),
        });
        expect((await git(created.path, "rev-parse", "HEAD")).trim()).toBe(head);
        expect((await git(sourcePath, "rev-parse", `refs/heads/${branchName}`)).trim()).toBe(head);
        await git(sourcePath, "worktree", "remove", created.path);
      };
      return { harness, path: created.path, remove, releaseUnpublishedCheckout };
    }

    it("deletes the branch it created and its config when nothing else would be lost", async ({
      onTestFinished,
    }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      await publishToBareRemote(root, sourcePath);
      const owned = await createOwned(sourcePath, dataDir, "bb/clean-thr_1");
      await git(
        sourcePath,
        "config",
        "branch.bb/clean-thr_1.merge",
        "refs/heads/main",
      );
      expect(await owned.remove()).toEqual(expectedRemoved());
      expect(existsSync(owned.path)).toBe(false);
      expect(await branchExists(sourcePath, "bb/clean-thr_1")).toBe(false);
      expect(await branchConfig(sourcePath, "bb/clean-thr_1")).toBe("");
      expect(progressText(owned.harness)).toContain(
        "Deleted branch bb/clean-thr_1",
      );
      await owned.harness.experimental_dispose();
    });

    it("deletes a branch whose commits are already on a remote", async ({
      onTestFinished,
    }) => {
      const { clone, dataDir } = await createClonedRepository(onTestFinished);
      const owned = await createOwned(clone, dataDir, "bb/pushed-thr_2");
      await commitIn(owned.path, "pushed.txt");
      await git(clone, "push", "origin", "bb/pushed-thr_2");
      expect(await owned.remove()).toEqual(expectedRemoved());
      expect(await branchExists(clone, "bb/pushed-thr_2")).toBe(false);
      await owned.harness.experimental_dispose();
    });

    it("keeps a branch with commits that exist nowhere else and reports why", async ({
      onTestFinished,
    }) => {
      const { clone, dataDir } = await createClonedRepository(onTestFinished);
      const owned = await createOwned(clone, dataDir, "bb/unpushed-thr_3");
      const head = await commitIn(owned.path, "local-only.txt");
      await owned.releaseUnpublishedCheckout();
      expect(await owned.remove()).toEqual(expectedRemoved());
      expect(existsSync(owned.path)).toBe(false);
      expect(
        (await git(clone, "rev-parse", "refs/heads/bb/unpushed-thr_3")).trim(),
      ).toBe(head);
      expect(progressText(owned.harness)).toContain(
        "Kept branch bb/unpushed-thr_3 because it has commits that are on no remote or tag, not in its base, and not squash-merged into its base",
      );
      await owned.harness.experimental_dispose();
    });

    it("keeps a branch whose commits survive only on another local branch", async ({
      onTestFinished,
    }) => {
      const { clone, dataDir } = await createClonedRepository(onTestFinished);
      const owned = await createOwned(clone, dataDir, "bb/copied-thr_9");
      const head = await commitIn(owned.path, "copied.txt");
      await git(clone, "branch", "my-copy", head);
      await owned.releaseUnpublishedCheckout();
      expect(await owned.remove()).toEqual(expectedRemoved());
      expect(
        (await git(clone, "rev-parse", "refs/heads/bb/copied-thr_9")).trim(),
      ).toBe(head);
      await owned.harness.experimental_dispose();
    });

    it("preserves the branch after a failed Git add (test-change-reason: the fork has no confirmed branch ownership on failed creation)", async ({
      onTestFinished,
    }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      await publishToBareRemote(root, sourcePath);
      await writeFile(
        join(sourcePath, ".git", "hooks", "post-checkout"),
        "#!/bin/sh\nexit 1\n",
        { mode: 0o755 },
      );
      const harness = createHarness(dataDir);
      onTestFinished(() => harness.experimental_dispose());
      const created = await harness.experimental_call(
        "create",
        createInput({
          operationId: "create",
          sourcePath,
          pathKey: "thr_10",
          branchName: "bb/failed-thr_10",
        }),
      );
      expect(created).toMatchObject({ status: "failed" });
      expect(
        await git(sourcePath, "worktree", "list", "--porcelain"),
      ).not.toContain("bb/failed-thr_10");
      expect((await git(sourcePath, "rev-parse", "refs/heads/bb/failed-thr_10")).trim()).toBe(
        (await git(sourcePath, "rev-parse", "HEAD")).trim(),
      );
      expect(progressText(harness)).not.toContain("Deleted branch bb/failed-thr_10");
    });

    it.for([
      ["deletes", "squash-merged", true],
      ["keeps", "squash-merged then extended", false],
      ["keeps", "partly squash-merged", false],
    ] as const)(
      "%s a branch that was %s into its base",
      async ([, scenario, deleted], { onTestFinished }) => {
        const { sourcePath, clone, dataDir } =
          await createClonedRepository(onTestFinished);
        const branch = "bb/squash-thr_9";
        const owned = await createOwned(clone, dataDir, branch);
        await commitIn(owned.path, "one.txt");
        await commitIn(owned.path, "two.txt");
        await git(clone, "push", "origin", branch);
        await commitIn(sourcePath, "unrelated.txt");
        if (scenario === "partly squash-merged") {
          await git(sourcePath, "checkout", `${branch}~1`, "--", "one.txt");
        } else {
          await git(sourcePath, "merge", "--squash", branch);
        }
        await git(sourcePath, "commit", "-m", "Squash (#1)");
        await git(sourcePath, "branch", "-D", branch);
        await git(clone, "fetch", "--prune", "origin");
        if (scenario === "squash-merged then extended") {
          await commitIn(owned.path, "three.txt");
        }
        await owned.releaseUnpublishedCheckout();
        expect(await owned.remove()).toEqual(expectedRemoved());
        expect(await branchExists(clone, branch)).toBe(!deleted);
        await owned.harness.experimental_dispose();
      },
    );

    it("deletes a squash-merged branch whose stored bare base trails origin", async ({
      onTestFinished,
    }) => {
      const { sourcePath, clone, dataDir } =
        await createClonedRepository(onTestFinished);
      const branch = "bb/squash-local-base-thr_9";
      const owned = await createOwned(clone, dataDir, branch, "main");
      await commitIn(owned.path, "one.txt");
      await git(clone, "push", "origin", branch);
      await git(sourcePath, "merge", "--squash", branch);
      await git(sourcePath, "commit", "-m", "Squash (#2)");
      await git(sourcePath, "branch", "-D", branch);
      await git(clone, "fetch", "--prune", "origin");
      await owned.releaseUnpublishedCheckout();
      expect(await owned.remove()).toEqual(expectedRemoved());
      expect(await branchExists(clone, branch)).toBe(false);
      await owned.harness.experimental_dispose();
    });

    it("keeps its branch when another checkout has it and never touches the user's branch", async ({
      onTestFinished,
    }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      await publishToBareRemote(root, sourcePath);
      const owned = await createOwned(sourcePath, dataDir, "bb/shared-thr_4");
      await git(owned.path, "switch", "-c", "my-feature");
      await git(sourcePath, "switch", "bb/shared-thr_4");
      expect(await owned.remove()).toEqual(expectedRemoved());
      expect(await branchExists(sourcePath, "bb/shared-thr_4")).toBe(true);
      expect(await branchExists(sourcePath, "my-feature")).toBe(true);
      expect(progressText(owned.harness)).toContain(
        "Kept branch bb/shared-thr_4 because another worktree has it checked out",
      );
      await owned.harness.experimental_dispose();
    });

    it("leaves branches alone when removal carries no owned branch", async ({
      onTestFinished,
    }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      await publishToBareRemote(root, sourcePath);
      const harness = createHarness(dataDir);
      const created = await harness.experimental_call(
        "create",
        createInput({
          operationId: "create",
          sourcePath,
          pathKey: "legacy",
          branchName: "bb/legacy-thr_5",
        }),
      );
      if (created.status !== "created") throw new Error(created.message);
      expect(
        await harness.experimental_call("remove", {
          operationId: "remove",
          pathKey: "legacy",
          path: created.path,
          ownedBranch: null,
          folderBranches: [],
        }),
      ).toEqual(expectedRemoved());
      expect(await branchExists(sourcePath, "bb/legacy-thr_5")).toBe(true);
      await harness.experimental_dispose();
    });

    it("still reports removal when the repository has moved away", async ({
      onTestFinished,
    }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      const harness = createHarness(dataDir);
      expect(
        await harness.experimental_call("remove", {
          operationId: "remove",
          pathKey: "gone",
          path: join(dataDir, "worktrees", "gone", "repo"),
          ownedBranch: {
            name: "bb/gone-thr_6",
            repositoryPath: join(root, "moved"),
            baseBranch: "main",
          },
          folderBranches: [],
        }),
      ).toEqual(expectedRemoved());
      expect(await branchExists(sourcePath, "main")).toBe(true);
      await harness.experimental_dispose();
    });

    it("restores a deleted pushed branch from its remote and owns it again", async ({
      onTestFinished,
    }) => {
      const { clone, dataDir } = await createClonedRepository(onTestFinished);
      const owned = await createOwned(clone, dataDir, "bb/restore-thr_7");
      const pushedHead = await commitIn(owned.path, "restored.txt");
      await git(clone, "push", "origin", "bb/restore-thr_7");
      await owned.remove();
      expect(await branchExists(clone, "bb/restore-thr_7")).toBe(false);
      const restored = await owned.harness.experimental_call("create", {
        ...createInput({
          operationId: "restore",
          sourcePath: clone,
          pathKey: "restore-2",
          branchName: "bb/restore-thr_7",
        }),
        branchMode: "reuse-existing",
      });
      if (restored.status !== "created") throw new Error(restored.message);
      expect(restored.ownsBranch).toBe(true);
      expect((await git(restored.path, "rev-parse", "HEAD")).trim()).toBe(
        pushedHead,
      );
      expect(
        (
          await git(restored.path, "rev-parse", "--abbrev-ref", "@{upstream}")
        ).trim(),
      ).toBe("origin/bb/restore-thr_7");
      await owned.harness.experimental_dispose();
    });

    it("owns a branch it kept again when a restore reuses it", async ({
      onTestFinished,
    }) => {
      const { clone, dataDir } = await createClonedRepository(onTestFinished);
      const owned = await createOwned(clone, dataDir, "bb/kept-thr_8");
      const head = await commitIn(owned.path, "kept.txt");
      await owned.releaseUnpublishedCheckout();
      await owned.remove();
      expect(
        (
          await git(clone, "config", "--get", "branch.bb/kept-thr_8.bbOwned")
        ).trim(),
      ).toBe("true");
      const restored = await owned.harness.experimental_call("create", {
        ...createInput({
          operationId: "restore",
          sourcePath: clone,
          pathKey: "kept-2",
          branchName: "bb/kept-thr_8",
        }),
        branchMode: "reuse-existing",
      });
      if (restored.status !== "created") throw new Error(restored.message);
      expect(restored.ownsBranch).toBe(true);
      expect((await git(restored.path, "rev-parse", "HEAD")).trim()).toBe(head);
      await owned.harness.experimental_dispose();
    });

    it("does not claim a branch it never kept when a restore reuses it", async ({
      onTestFinished,
    }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      await publishToBareRemote(root, sourcePath);
      await git(sourcePath, "branch", "my-feature");
      const harness = createHarness(dataDir);
      const restored = await harness.experimental_call("create", {
        ...createInput({
          operationId: "restore",
          sourcePath,
          pathKey: "user-branch",
          branchName: "my-feature",
        }),
        branchMode: "reuse-existing",
      });
      if (restored.status !== "created") throw new Error(restored.message);
      expect(restored.ownsBranch).toBe(false);
      await harness.experimental_dispose();
    });

    it("abandons failed setup for an existing workspace without deleting its unowned branch", async ({
      onTestFinished,
    }) => {
      const { root, sourcePath, dataDir } =
        await createSourceRepository(onTestFinished);
      await publishToBareRemote(root, sourcePath);
      await git(sourcePath, "branch", "my-feature");
      const harness = createHarness(dataDir);
      const input = {
        ...createInput({
          operationId: "reuse-failed-setup",
          sourcePath,
          pathKey: "user-branch",
          branchName: "my-feature",
        }),
        branchMode: "reuse-existing" as const,
      };
      const created = await harness.experimental_call("create", input);
      if (created.status !== "created") throw new Error(created.message);
      expect(created.ownsBranch).toBe(false);
      await rm(`${created.path}.completed`);
      await mkdir(`${created.path}.completed`);

      const failed = await harness.experimental_call("create", {
        ...input,
        operationId: "reuse-failed-setup-retry",
      });

      expect(failed.status).toBe("failed");
      expect(existsSync(created.path)).toBe(false);
      expect(await branchExists(sourcePath, "my-feature")).toBe(true);
      await harness.experimental_dispose();
    });
  });
});

const lingeringProcesses: ReturnType<typeof spawn>[] = [];

afterEach(() => {
  for (const child of lingeringProcesses.splice(0)) {
    child.kill("SIGKILL");
  }
});

function spawnLingeringProcess(cwd: string) {
  const child = spawn(
    process.execPath,
    ["-e", "setTimeout(() => {}, 300_000)"],
    {
      cwd,
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
  lingeringProcesses.push(child);
  return child;
}

interface ManagedWorktree {
  root: string;
  sourcePath: string;
  dataDir: string;
  harness: ReturnType<typeof createHarness>;
  pathKey: string;
  branchName: string;
  path: string;
  completionPath: string;
  lingering: ReturnType<typeof spawn>;
}

async function createManagedWorktree(
  options: {
    publish?: boolean;
    pathKey?: string;
    branchName?: string;
    prepareSource?: (sourcePath: string) => Promise<void>;
    afterPublish?: (sourcePath: string) => Promise<void>;
  } = {},
): Promise<ManagedWorktree> {
  const { root, sourcePath, dataDir } = await createSourceRepository();
  await options.prepareSource?.(sourcePath);
  if (options.publish !== false) {
    await publishToBareRemote(root, sourcePath);
  }
  await options.afterPublish?.(sourcePath);
  const harness = createHarness(dataDir);
  const pathKey = options.pathKey ?? "thr_keep";
  const branchName = options.branchName ?? `bb/${pathKey}`;
  const created = await harness.experimental_call(
    "create",
    createInput({ operationId: "create", sourcePath, pathKey, branchName }),
  );
  if (created.status !== "created") throw new Error(created.message);
  return {
    root,
    sourcePath,
    dataDir,
    harness,
    pathKey,
    branchName,
    path: created.path,
    completionPath: `${created.path}.completed`,
    lingering: spawnLingeringProcess(created.path),
  };
}

async function stopLingering(worktree: ManagedWorktree): Promise<void> {
  worktree.lingering.kill("SIGKILL");
  await expect
    .poll(() => isPidAlive(worktree.lingering.pid ?? 0), { timeout: 10_000 })
    .toBe(false);
}

async function startMergeWithResolvedConflicts(
  worktree: ManagedWorktree,
  resolveTo: "ours" | "theirs",
): Promise<string> {
  const files = ["merge-a.txt", "merge-b.txt", "merge-c.txt"];
  const writeAll = async (content: string) => {
    for (const file of files)
      await writeFile(join(worktree.path, file), content);
    await git(worktree.path, "add", ...files);
  };
  await writeAll("base\n");
  await git(worktree.path, "commit", "-m", "base");
  await git(worktree.path, "push", "--set-upstream", "origin", "HEAD");
  await git(worktree.path, "checkout", "-b", "merge-side");
  await writeAll("side\n");
  await git(worktree.path, "commit", "-m", "side");
  await git(worktree.path, "push", "origin", "merge-side");
  await git(worktree.path, "checkout", worktree.branchName);
  await writeAll("branch\n");
  await git(worktree.path, "commit", "-m", "branch");
  await git(worktree.path, "push", "origin", "HEAD");
  await expect(
    git(worktree.path, "merge", "--no-edit", "merge-side"),
  ).rejects.toThrow();
  await git(worktree.path, "checkout", `--${resolveTo}`, ...files);
  await git(worktree.path, "add", ...files);
  const gitDir = (
    await git(worktree.path, "rev-parse", "--absolute-git-dir")
  ).trim();
  expect(existsSync(join(gitDir, "MERGE_HEAD"))).toBe(true);
  expect((await git(worktree.path, "ls-files", "--unmerged")).trim()).toBe("");
  return gitDir;
}

async function commitFile(cwd: string, name: string): Promise<string> {
  await writeFile(join(cwd, name), `${name}\n`);
  await git(cwd, "add", name);
  await git(cwd, "commit", "-m", `add ${name}`);
  return (await git(cwd, "rev-parse", "HEAD")).trim();
}

async function registeredWorktrees(sourcePath: string): Promise<string[]> {
  const listing = await git(sourcePath, "worktree", "list", "--porcelain");
  return Promise.all(
    listing
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => realpath(line.slice("worktree ".length))),
  );
}

async function expectWorktreeIntact(worktree: ManagedWorktree): Promise<void> {
  expect(existsSync(worktree.path)).toBe(true);
  expect(existsSync(worktree.completionPath)).toBe(true);
  expect(await registeredWorktrees(worktree.sourcePath)).toContain(
    await realpath(worktree.path),
  );
  expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(true);
}

async function expectWorktreeRemoved(worktree: ManagedWorktree): Promise<void> {
  expect(existsSync(worktree.path)).toBe(false);
  expect(existsSync(worktree.completionPath)).toBe(false);
  expect(
    existsSync(join(worktree.dataDir, "worktrees", worktree.pathKey)),
  ).toBe(false);
  expect(await registeredWorktrees(worktree.sourcePath)).not.toContain(
    join(
      await realpath(worktree.dataDir),
      "worktrees",
      worktree.pathKey,
      basename(worktree.path),
    ),
  );
  expect(
    await git(
      worktree.sourcePath,
      "show-ref",
      "--verify",
      `refs/heads/${worktree.branchName}`,
    ),
  ).not.toBe("");
  expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(false);
}

function removeFrom(
  worktree: ManagedWorktree,
  path: string | null = worktree.path,
) {
  return worktree.harness.experimental_call("remove", {
    operationId: "remove",
    pathKey: worktree.pathKey,
    path,
    ownedBranch: null,
    folderBranches: [],
  });
}

describe.skipIf(process.platform === "win32")(
  "worktree removal preservation",
  () => {
    interface PreservationCase {
      name: string;
      reason: string;
      options?: Parameters<typeof createManagedWorktree>[0];
      prepare: (worktree: ManagedWorktree) => Promise<() => Promise<void>>;
    }

    const preservationCases: PreservationCase[] = [
      {
        name: "a modified tracked file",
        reason: "uncommitted changes",
        prepare: async (worktree) => {
          await writeFile(join(worktree.path, "README.md"), "edited\n");
          return async () => {
            expect(
              await readFile(join(worktree.path, "README.md"), "utf8"),
            ).toBe("edited\n");
          };
        },
      },
      {
        name: "an untracked file",
        reason: "uncommitted changes",
        prepare: async (worktree) => {
          await writeFile(join(worktree.path, "notes.txt"), "draft\n");
          return async () => {
            expect(
              await readFile(join(worktree.path, "notes.txt"), "utf8"),
            ).toBe("draft\n");
          };
        },
      },
      {
        name: "a commit that was never pushed",
        reason: "not reachable from any remote-tracking branch",
        prepare: async (worktree) => {
          const sha = await commitFile(worktree.path, "work.txt");
          return async () => {
            expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(
              sha,
            );
            expect(
              (
                await git(worktree.sourcePath, "rev-parse", worktree.branchName)
              ).trim(),
            ).toBe(sha);
          };
        },
      },
      {
        name: "a repository with no remote at all",
        reason: "not reachable from any remote-tracking branch",
        options: { publish: false },
        prepare: async (worktree) => async () => {
          expect(existsSync(join(worktree.path, "README.md"))).toBe(true);
        },
      },
      {
        name: "a detached HEAD on a unique commit",
        reason: "not reachable from any remote-tracking branch",
        prepare: async (worktree) => {
          await git(worktree.path, "checkout", "--detach");
          const sha = await commitFile(worktree.path, "detached.txt");
          return async () => {
            expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(
              sha,
            );
            expect(existsSync(join(worktree.path, "detached.txt"))).toBe(true);
          };
        },
      },
      {
        name: "the .keep-worktree marker on an otherwise clean published worktree",
        reason: ".keep-worktree",
        prepare: async (worktree) => {
          const commonDir = (
            await git(worktree.path, "rev-parse", "--git-common-dir")
          ).trim();
          await appendFile(
            join(resolve(worktree.path, commonDir), "info", "exclude"),
            ".keep-worktree\n",
          );
          await writeFile(join(worktree.path, ".keep-worktree"), "");
          expect(await git(worktree.path, "status", "--porcelain")).toBe("");
          return async () => {
            expect(existsSync(join(worktree.path, ".keep-worktree"))).toBe(
              true,
            );
          };
        },
      },
      {
        name: "a locked worktree",
        reason: "locked",
        prepare: async (worktree) => {
          await git(worktree.sourcePath, "worktree", "lock", worktree.path);
          return async () => {
            expect(
              await git(worktree.sourcePath, "worktree", "list", "--porcelain"),
            ).toContain("locked");
          };
        },
      },
      ...["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].map(
        (name): PreservationCase => ({
          name: `an in-progress ${name}`,
          reason: name,
          prepare: async (worktree) => {
            const gitDir = (
              await git(worktree.path, "rev-parse", "--absolute-git-dir")
            ).trim();
            const head = (await git(worktree.path, "rev-parse", "HEAD")).trim();
            await writeFile(join(gitDir, name), `${head}\n`);
            return async () => {
              expect(existsSync(join(gitDir, name))).toBe(true);
            };
          },
        }),
      ),
      {
        name: "a real merge in progress with every conflict resolved to this branch and staged, nothing else changed",
        reason: "MERGE_HEAD",
        prepare: async (worktree) => {
          const gitDir = await startMergeWithResolvedConflicts(
            worktree,
            "ours",
          );
          expect(await git(worktree.path, "status", "--porcelain")).toBe("");
          return async () => {
            expect(existsSync(join(gitDir, "MERGE_HEAD"))).toBe(true);
            expect(
              await readFile(join(worktree.path, "merge-a.txt"), "utf8"),
            ).toBe("branch\n");
          };
        },
      },
      {
        name: "a real merge in progress with every conflict resolved to the other branch and staged",
        reason: "uncommitted changes",
        prepare: async (worktree) => {
          const gitDir = await startMergeWithResolvedConflicts(
            worktree,
            "theirs",
          );
          expect(
            (await git(worktree.path, "diff", "--cached", "--name-only"))
              .trim()
              .split("\n"),
          ).toEqual(["merge-a.txt", "merge-b.txt", "merge-c.txt"]);
          return async () => {
            expect(existsSync(join(gitDir, "MERGE_HEAD"))).toBe(true);
            expect(
              await readFile(join(worktree.path, "merge-a.txt"), "utf8"),
            ).toBe("side\n");
          };
        },
      },
      {
        name: "an in-progress rebase",
        reason: "rebase-merge",
        prepare: async (worktree) => {
          const gitDir = (
            await git(worktree.path, "rev-parse", "--absolute-git-dir")
          ).trim();
          await mkdir(join(gitDir, "rebase-merge"));
          return async () => {
            expect(existsSync(join(gitDir, "rebase-merge"))).toBe(true);
          };
        },
      },
      {
        name: "a staged new file",
        reason: "uncommitted changes",
        prepare: async (worktree) => {
          await writeFile(join(worktree.path, "staged.txt"), "staged\n");
          await git(worktree.path, "add", "staged.txt");
          return async () => {
            expect(
              await git(worktree.path, "diff", "--cached", "--name-only"),
            ).toContain("staged.txt");
          };
        },
      },
      {
        name: "a stash made on its branch",
        reason: "stashed change",
        prepare: async (worktree) => {
          await writeFile(join(worktree.path, "README.md"), "stashed\n");
          await git(worktree.path, "stash", "push");
          expect(await git(worktree.path, "status", "--porcelain")).toBe("");
          return async () => {
            expect(await git(worktree.path, "stash", "list")).toContain(
              worktree.branchName,
            );
          };
        },
      },
      {
        name: "a commit on a branch that is ahead of its upstream",
        reason: "not reachable from any remote-tracking branch",
        prepare: async (worktree) => {
          await git(worktree.path, "push", "--set-upstream", "origin", "HEAD");
          const sha = await commitFile(worktree.path, "ahead.txt");
          return async () => {
            expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(
              sha,
            );
          };
        },
      },
    ];

    it.each(preservationCases)(
      "keeps the worktree, its marker and its processes alive for $name",
      async ({ reason, options, prepare }) => {
        const worktree = await createManagedWorktree(options);
        try {
          const verifySurvived = await prepare(worktree);
          const result = await removeFrom(worktree);
          expect(result).toMatchObject({
            status: "retained",
            message: expect.stringContaining(worktree.path),
          });
          expect(result.status === "retained" ? result.message : "").toContain(
            reason,
          );
          await verifySurvived();
          await expectWorktreeIntact(worktree);
        } finally {
          await worktree.harness.experimental_dispose();
        }
      },
    );

    it("checks preservation before Git's forced worktree removal", async () => {
      const worktree = await createManagedWorktree();
      try {
        await writeFile(join(worktree.path, "notes.txt"), "draft\n");
        const result = await removeFrom(worktree);
        expect(result).toMatchObject({
          status: "retained",
          message: expect.stringContaining("uncommitted changes"),
        });
        expect(await readFile(join(worktree.path, "notes.txt"), "utf8")).toBe(
          "draft\n",
        );
        await expectWorktreeIntact(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("says the branch has no upstream when it keeps unpublished commits on it", async () => {
      const worktree = await createManagedWorktree();
      try {
        await commitFile(worktree.path, "local.txt");
        await stopLingering(worktree);
        const result = await removeFrom(worktree);
        expect(result.status === "retained" ? result.message : "").toContain(
          `${worktree.branchName} has no upstream`,
        );
        expect(existsSync(worktree.path)).toBe(true);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("does not blame a missing upstream when the branch has one", async () => {
      const worktree = await createManagedWorktree();
      try {
        await git(worktree.path, "push", "--set-upstream", "origin", "HEAD");
        await commitFile(worktree.path, "ahead.txt");
        await stopLingering(worktree);
        const result = await removeFrom(worktree);
        const message = result.status === "retained" ? result.message : "";
        expect(message).toContain("not reachable from any remote-tracking");
        expect(message).not.toContain("no upstream");
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("removes a clean zero-commit worktree whose base commit is published", async () => {
      const worktree = await createManagedWorktree();
      try {
        const base = (await git(worktree.path, "rev-parse", "HEAD")).trim();
        expect(
          (await git(worktree.path, "branch", "-r", "--contains", base)).trim(),
        ).not.toBe("");
        expect(
          (
            await git(worktree.path, "rev-list", "--count", `${base}..HEAD`)
          ).trim(),
        ).toBe("0");
        await stopLingering(worktree);
        await delay(FILE_TIMESTAMP_LAG_MS + 50);
        expect(await removeFrom(worktree)).toEqual(expectedRemoved());
        await expectWorktreeRemoved(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("keeps a clean zero-commit worktree whose base commit exists only locally, and names the base", async () => {
      let localBase = "";
      const worktree = await createManagedWorktree({
        afterPublish: async (sourcePath) => {
          await commitFile(sourcePath, "local-only-base.txt");
          localBase = (await git(sourcePath, "rev-parse", "HEAD")).trim();
        },
      });
      try {
        expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(
          localBase,
        );
        expect(
          await git(worktree.path, "branch", "-r", "--contains", localBase),
        ).toBe("");
        expect(await git(worktree.path, "status", "--porcelain")).toBe("");
        await stopLingering(worktree);
        const result = await removeFrom(worktree);
        const message = result.status === "retained" ? result.message : "";
        expect(result.status).toBe("retained");
        expect(message).toContain(`base commit ${localBase}`);
        expect(message).toContain("not reachable from any remote-tracking");
        expect(existsSync(worktree.path)).toBe(true);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("removes a worktree whose commits were published from elsewhere, once it has fetched", async () => {
      const worktree = await createManagedWorktree();
      try {
        const sha = await commitFile(worktree.path, "elsewhere.txt");
        const remoteUrl = (
          await git(worktree.path, "remote", "get-url", "origin")
        ).trim();
        await git(
          worktree.path,
          "push",
          remoteUrl,
          "HEAD:refs/heads/published-elsewhere",
        );
        expect(
          await git(worktree.path, "branch", "-r", "--contains", sha),
        ).toBe("");
        await stopLingering(worktree);
        await delay(FILE_TIMESTAMP_LAG_MS + 50);
        expect(await removeFrom(worktree)).toEqual(expectedRemoved());
        await expectWorktreeRemoved(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("keeps a worktree it could not fetch to check", async () => {
      const worktree = await createManagedWorktree();
      try {
        await git(
          worktree.path,
          "remote",
          "set-url",
          "origin",
          join(worktree.root, "no-such-remote.git"),
        );
        await stopLingering(worktree);
        const result = await removeFrom(worktree);
        expect(result.status === "retained" ? result.message : "").toContain(
          "could not fetch its remotes",
        );
        expect(existsSync(worktree.path)).toBe(true);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("removes a worktree whose stash belongs to another branch", async () => {
      const worktree = await createManagedWorktree();
      try {
        await writeFile(join(worktree.sourcePath, "README.md"), "other\n");
        await git(worktree.sourcePath, "stash", "push");
        await stopLingering(worktree);
        await delay(FILE_TIMESTAMP_LAG_MS + 50);
        expect(await removeFrom(worktree)).toEqual(expectedRemoved());
        await expectWorktreeRemoved(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("removes a clean published worktree with ignored dependency files", async () => {
      const worktree = await createManagedWorktree({
        prepareSource: async (sourcePath) => {
          await writeFile(join(sourcePath, ".gitignore"), "node_modules/\n");
          await git(sourcePath, "add", ".");
          await git(sourcePath, "commit", "-m", "ignore dependencies");
        },
      });
      try {
        await mkdir(join(worktree.path, "node_modules", "pkg"), {
          recursive: true,
        });
        await writeFile(join(worktree.path, "node_modules", "pkg", "i.js"), "");
        await stopLingering(worktree);
        await delay(FILE_TIMESTAMP_LAG_MS + 50);
        expect(await removeFrom(worktree)).toEqual(expectedRemoved());
        await expectWorktreeRemoved(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("removes a worktree with no upstream whose HEAD is reachable from another remote branch", async () => {
      const worktree = await createManagedWorktree();
      try {
        await commitFile(worktree.path, "shared.txt");
        await git(worktree.path, "push", "origin", "HEAD:refs/heads/other");
        expect(
          (
            await git(
              worktree.sourcePath,
              "for-each-ref",
              "--format=%(upstream)",
              `refs/heads/${worktree.branchName}`,
            )
          ).trim(),
        ).toBe("");
        await stopLingering(worktree);
        await delay(FILE_TIMESTAMP_LAG_MS + 50);
        expect(await removeFrom(worktree)).toEqual(expectedRemoved());
        await expectWorktreeRemoved(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("removes a worktree detached at a published commit", async () => {
      const worktree = await createManagedWorktree();
      try {
        await git(worktree.path, "checkout", "--detach", "origin/main");
        await stopLingering(worktree);
        await delay(FILE_TIMESTAMP_LAG_MS + 50);
        expect(await removeFrom(worktree)).toEqual(expectedRemoved());
        await expectWorktreeRemoved(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("keeps a symlinked path and the worktree it points at", async () => {
      const target = await createManagedWorktree({ pathKey: "thr_target" });
      try {
        const linkPath = join(target.dataDir, "worktrees", "thr_link", "repo");
        await mkdir(join(target.dataDir, "worktrees", "thr_link"), {
          recursive: true,
        });
        await symlink(target.path, linkPath);
        const result = await target.harness.experimental_call("remove", {
          operationId: "remove-link",
          pathKey: "thr_link",
          path: linkPath,
          ownedBranch: null,
          folderBranches: [],
        });
        expect(result).toMatchObject({
          status: "retained",
          message: expect.stringContaining("symbolic link"),
        });
        expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
        await expectWorktreeIntact(target);
      } finally {
        await target.harness.experimental_dispose();
      }
    });

    it("keeps a directory outside the managed worktree root", async () => {
      const { root, dataDir } = await createSourceRepository();
      const harness = createHarness(dataDir);
      const outside = join(root, "outside");
      await mkdir(outside);
      await mkdir(join(dataDir, "worktrees", "thr_outside"), {
        recursive: true,
      });
      await writeFile(join(outside, "precious.txt"), "keep\n");
      const result = await harness.experimental_call("remove", {
        operationId: "remove-outside",
        pathKey: "thr_outside",
        path: outside,
        ownedBranch: null,
        folderBranches: [],
      });
      expect(result).toMatchObject({
        status: "retained",
        message: expect.stringContaining(
          "outside the managed worktree directory",
        ),
      });
      expect(await readFile(join(outside, "precious.txt"), "utf8")).toBe(
        "keep\n",
      );
      await harness.experimental_dispose();
    });

    it("keeps a stray non-git directory under the path key inside a wrapping repository", async () => {
      const worktree = await createManagedWorktree();
      try {
        await git(worktree.dataDir, "init", "--initial-branch=main");
        const stray = join(
          worktree.dataDir,
          "worktrees",
          worktree.pathKey,
          "stray",
        );
        await mkdir(stray);
        await writeFile(join(stray, "data.txt"), "keep\n");
        const result = await removeFrom(worktree, null);
        expect(result).toMatchObject({
          status: "retained",
          message: expect.stringContaining(stray),
        });
        expect(await readFile(join(stray, "data.txt"), "utf8")).toBe("keep\n");
        await expectWorktreeIntact(worktree);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("keeps a worktree whose Git administrative directory is gone", async () => {
      const worktree = await createManagedWorktree();
      try {
        await writeFile(join(worktree.path, "orphaned.txt"), "keep\n");
        await rm(join(worktree.sourcePath, ".git", "worktrees"), {
          recursive: true,
          force: true,
        });
        const result = await removeFrom(worktree);
        expect(result).toMatchObject({
          status: "retained",
          message: expect.stringContaining(worktree.path),
        });
        expect(
          await readFile(join(worktree.path, "orphaned.txt"), "utf8"),
        ).toBe("keep\n");
        expect(existsSync(worktree.completionPath)).toBe(true);
        expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(true);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("keeps the completion marker so a retried create resumes the preserved worktree", async () => {
      const worktree = await createManagedWorktree();
      try {
        await commitFile(worktree.path, "work.txt");
        expect(await removeFrom(worktree)).toMatchObject({
          status: "retained",
        });
        expect(existsSync(worktree.completionPath)).toBe(true);
        const retried = await worktree.harness.experimental_call(
          "create",
          createInput({
            operationId: "retry",
            sourcePath: worktree.sourcePath,
            pathKey: worktree.pathKey,
            branchName: worktree.branchName,
          }),
        );
        expect(retried).toMatchObject({
          status: "created",
          path: worktree.path,
        });
        expect(existsSync(join(worktree.path, "work.txt"))).toBe(true);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    async function addSiblingWorktree(
      worktree: ManagedWorktree,
      name: string,
    ): Promise<{ path: string; completionPath: string }> {
      const siblingPath = join(
        worktree.dataDir,
        "worktrees",
        worktree.pathKey,
        name,
      );
      await git(
        worktree.sourcePath,
        "worktree",
        "add",
        "--detach",
        siblingPath,
        "origin/main",
      );
      await writeFile(`${siblingPath}.completed`, `${name}\n`);
      return { path: siblingPath, completionPath: `${siblingPath}.completed` };
    }

    it("retains every target untouched when any one of several is protected", async () => {
      const worktree = await createManagedWorktree({ pathKey: "thr_two" });
      try {
        const sibling = await addSiblingWorktree(worktree, "protected");
        await writeFile(join(sibling.path, "notes.txt"), "draft\n");
        const result = await removeFrom(worktree, null);
        expect(result).toMatchObject({
          status: "retained",
          message: expect.stringContaining(sibling.path),
        });
        await expectWorktreeIntact(worktree);
        expect(existsSync(sibling.path)).toBe(true);
        expect(existsSync(sibling.completionPath)).toBe(true);
        expect(await readFile(join(sibling.path, "notes.txt"), "utf8")).toBe(
          "draft\n",
        );
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("defers a path-key removal and signals nothing while a program still runs in a sibling worktree", async () => {
      const worktree = await createManagedWorktree({ pathKey: "thr_race" });
      try {
        const sibling = await addSiblingWorktree(worktree, "late-writer");
        const writer = spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.writeFileSync("late.txt", "written while stopping\\n");
  process.exit(0);
});
setTimeout(() => {}, 300_000);`,
          ],
          { cwd: sibling.path, detached: true, stdio: "ignore" },
        );
        writer.unref();
        lingeringProcesses.push(writer);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await stopLingering(worktree);

        const result = await removeFrom(worktree, null);

        expect(result.status).toBe("retained");
        const message = result.status === "retained" ? result.message : "";
        expect(message).toContain(sibling.path);
        expect(message).toContain("in use by");
        expect(isPidAlive(writer.pid ?? 0)).toBe(true);
        expect(existsSync(join(sibling.path, "late.txt"))).toBe(false);
        expect(existsSync(worktree.path)).toBe(true);
        expect(existsSync(sibling.completionPath)).toBe(true);
        expect(await registeredWorktrees(worktree.sourcePath)).toContain(
          await realpath(sibling.path),
        );
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    it("retains a worktree with an initialized submodule by its submodule, not by a Git status failure, with its marker intact", async () => {
      const worktree = await createManagedWorktree({
        pathKey: "thr_submodule",
        prepareSource: async (sourcePath) => {
          const submodule = join(dirname(sourcePath), "sub");
          await mkdir(submodule);
          await git(submodule, "init", "--initial-branch=main");
          await writeFile(join(submodule, "s.txt"), "s\n");
          await git(submodule, "add", ".");
          await git(submodule, "commit", "-m", "sub");
          await git(
            sourcePath,
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            submodule,
            "libs/sub",
          );
          await git(sourcePath, "commit", "-m", "add submodule");
        },
      });
      try {
        await git(
          worktree.path,
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "update",
          "--init",
        );
        expect(await git(worktree.path, "status", "--porcelain")).toBe("");
        await stopLingering(worktree);

        const result = await removeFrom(worktree);

        expect(result.status).toBe("retained");
        const message = result.status === "retained" ? result.message : "";
        expect(message).toContain(`Kept ${worktree.path}`);
        expect(message).not.toContain("could not read its Git status");
        expect(message).toContain(
          "has submodule repositories in its Git metadata (modules/libs), and removing the worktree would delete them with any unpushed commits",
        );
        expect(message).toContain(
          "has an initialized submodule at libs/sub, whose files would be deleted with the worktree",
        );
        expect(existsSync(join(worktree.path, "README.md"))).toBe(true);
        expect(existsSync(worktree.completionPath)).toBe(true);
        expect(await registeredWorktrees(worktree.sourcePath)).toContain(
          await realpath(worktree.path),
        );
        expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(false);
      } finally {
        await worktree.harness.experimental_dispose();
      }
    });

    describe("create-side cleanup", () => {
      it("keeps a wrong-branch target that holds a unique commit instead of replacing it", async () => {
        const worktree = await createManagedWorktree({ pathKey: "replace" });
        try {
          await git(worktree.path, "checkout", "-b", "wrong-branch");
          const sha = await commitFile(worktree.path, "unique.txt");
          const retried = await worktree.harness.experimental_call(
            "create",
            createInput({
              operationId: "retry",
              sourcePath: worktree.sourcePath,
              pathKey: worktree.pathKey,
              branchName: worktree.branchName,
            }),
          );
          expect(retried).toMatchObject({
            status: "failed",
            message: expect.stringContaining("left alone"),
          });
          expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(
            sha,
          );
          expect(existsSync(join(worktree.path, "unique.txt"))).toBe(true);
        } finally {
          await worktree.harness.experimental_dispose();
        }
      });

      it("keeps an abandoned earlier attempt whether or not it is published, leaving its removal to its owner", async () => {
        const worktree = await createManagedWorktree({
          pathKey: "thr_7",
          branchName: "bb/abandoned",
        });
        try {
          const sha = await commitFile(worktree.path, "unpushed.txt");
          const retry = createInput({
            operationId: "retry",
            sourcePath: worktree.sourcePath,
            pathKey: "thr_7-2",
            branchName: "bb/abandoned",
          });
          expect(
            await worktree.harness.experimental_call("create", retry),
          ).toMatchObject({
            status: "failed",
            message: expect.stringContaining(worktree.path),
          });
          expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(
            sha,
          );

          await git(
            worktree.path,
            "push",
            "origin",
            "HEAD:refs/heads/abandoned",
          );
          const second = await worktree.harness.experimental_call(
            "create",
            retry,
          );
          expect(second).toMatchObject({
            status: "failed",
            message: expect.stringContaining("left alone"),
          });
          expect(existsSync(worktree.path)).toBe(true);
          expect((await git(worktree.path, "rev-parse", "HEAD")).trim()).toBe(
            sha,
          );
        } finally {
          await worktree.harness.experimental_dispose();
        }
      });

      it("keeps a just-created target whose setup failed in place until a retention record exists", async () => {
        const { sourcePath, dataDir } = await createSourceRepository();
        const hookPath = join(sourcePath, ".git", "hooks", "post-checkout");
        await writeFile(
          hookPath,
          "#!/bin/sh\nln -s /nonexistent-bb-test/completed ../repo.completed\n",
          { mode: 0o755 },
        );
        const harness = createHarness(dataDir);
        const result = await harness.experimental_call(
          "create",
          createInput({
            operationId: "create-fail",
            sourcePath,
            pathKey: "thr_fail",
            branchName: "bb/fail",
          }),
        );
        expect(result.status).toBe("failed");
        expect(existsSync(join(dataDir, "worktrees", "thr_fail"))).toBe(true);
        expect(JSON.stringify(result)).toContain("stays in place");
        await harness.experimental_dispose();
      });

      it("refuses a fresh-create removal when HEAD moved since the attempt created the worktree, before stopping anything", async () => {
        const worktree = await createManagedWorktree({ publish: false });
        try {
          const createdHead = (
            await git(worktree.path, "rev-parse", "HEAD")
          ).trim();
          await commitFile(worktree.path, "after-create.txt");
          await expect(
            removeWorktree({
              path: worktree.path,
              rootPath: join(worktree.dataDir, "worktrees"),
              trashRoot: join(
                join(worktree.dataDir, "worktrees"),
                "..",
                ".trash",
              ),
              createdBy: { head: createdHead, copies: new Map() },
            }),
          ).rejects.toMatchObject({ code: "worktree_preserved" });
          expect(existsSync(join(worktree.path, "after-create.txt"))).toBe(
            true,
          );
          expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(true);
        } finally {
          await worktree.harness.experimental_dispose();
        }
      });

      it("never treats an edit made right after the copy as bb's own", async () => {
        const worktree = await createManagedWorktree({ publish: false });
        try {
          await writeFile(
            join(worktree.sourcePath, ".worktreeinclude"),
            "inc/\n",
          );
          await mkdir(join(worktree.sourcePath, "inc"));
          await writeFile(join(worktree.sourcePath, "inc", "a.env"), "A=1\n");
          const createdBy: CreatedBy = {
            head: (await git(worktree.path, "rev-parse", "HEAD")).trim(),
            copies: new Map(),
          };
          const copied = join(worktree.path, "inc", "a.env");

          await copyWorktreeIncludeFiles({
            sourcePath: worktree.sourcePath,
            targetPath: worktree.path,
            ledger: {
              expect: fingerprintSource,
              begin: (relativePath) => {
                beginCopy(createdBy, relativePath);
                writeFileSync(copied, "A=2\n");
              },
              record: (relativePath, file, expected) =>
                recordCopy(createdBy, relativePath, file, expected),
            },
          });
          await expect(
            removeWorktree({
              path: worktree.path,
              rootPath: join(worktree.dataDir, "worktrees"),
              trashRoot: join(
                join(worktree.dataDir, "worktrees"),
                "..",
                ".trash",
              ),
              createdBy,
            }),
          ).rejects.toMatchObject({ code: "worktree_preserved" });
          expect(await readFile(copied, "utf8")).toBe("A=2\n");
          expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(true);
        } finally {
          await worktree.harness.experimental_dispose();
        }
      });

      it("never deletes through a recorded copy whose folder now links outside the worktree", async () => {
        const worktree = await createManagedWorktree({ publish: false });
        try {
          const createdHead = (
            await git(worktree.path, "rev-parse", "HEAD")
          ).trim();
          const outside = join(worktree.root, "outside");
          await mkdir(outside);
          await writeFile(join(outside, "a.env"), "A=outside\n");
          await symlink(outside, join(worktree.path, "inc"));
          const print = createHash("sha256")
            .update("A=outside\n")
            .digest("hex");
          await expect(
            removeWorktree({
              path: worktree.path,
              rootPath: join(worktree.dataDir, "worktrees"),
              trashRoot: join(
                join(worktree.dataDir, "worktrees"),
                "..",
                ".trash",
              ),
              createdBy: {
                head: createdHead,
                copies: new Map([
                  [
                    "inc/a.env",
                    {
                      state: "recorded",
                      sha256: print,
                      size: 10,
                      mode: 0o100644,
                    },
                  ],
                ]),
              },
            }),
          ).rejects.toMatchObject({ code: "worktree_preserved" });
          expect(await readFile(join(outside, "a.env"), "utf8")).toBe(
            "A=outside\n",
          );
          expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(true);
        } finally {
          await worktree.harness.experimental_dispose();
        }
      });

      it("refuses a fresh-create removal while a copy has no recorded contents, before stopping anything", async () => {
        const worktree = await createManagedWorktree({ publish: false });
        try {
          const createdHead = (
            await git(worktree.path, "rev-parse", "HEAD")
          ).trim();
          await expect(
            removeWorktree({
              path: worktree.path,
              rootPath: join(worktree.dataDir, "worktrees"),
              trashRoot: join(
                join(worktree.dataDir, "worktrees"),
                "..",
                ".trash",
              ),
              createdBy: {
                head: createdHead,
                copies: new Map([["README.md", { state: "pending" }]]),
              },
            }),
          ).rejects.toMatchObject({
            code: "worktree_preserved",
            message: expect.stringContaining("stays in place"),
          });
          expect(existsSync(join(worktree.path, "README.md"))).toBe(true);
          expect(isPidAlive(worktree.lingering.pid ?? 0)).toBe(true);
        } finally {
          await worktree.harness.experimental_dispose();
        }
      });
    });
  },
);

describe("folder worktrees", () => {
  async function createProject(onTestFinished: TestContext["onTestFinished"]) {
    const { root, sourcePath, dataDir } = await createSourceRepository(
      onTestFinished,
      "app",
    );
    await publishToBareRemote(root, sourcePath);
    const folder = async (name: string) => {
      const folderPath = join(root, "folders", name);
      const remoteRoot = join(root, "folder-remotes", name);
      await mkdir(folderPath, { recursive: true });
      await mkdir(remoteRoot, { recursive: true });
      await cp(repositoryTemplate, folderPath, { recursive: true });
      await publishToBareRemote(remoteRoot, folderPath);
      return folderPath;
    };
    const harness = createHarness(dataDir);
    onTestFinished(() => harness.experimental_dispose());
    const main = await harness.experimental_call("create", {
      ...createInput({
        operationId: "create",
        sourcePath,
        pathKey: "thr_folders",
        branchName: "unused",
      }),
      branchName: null,
    });
    if (main.status !== "created") throw new Error(main.message);
    return { root, sourcePath, dataDir, harness, main, folder };
  }

  it("makes each folder's worktree next to the main one on the same branch, and removal deletes every worktree and branch", async ({
    onTestFinished,
  }) => {
    const project = await createProject(onTestFinished);
    const api = await project.folder("api");
    const sameName = await project.folder("app");
    const created = await project.harness.experimental_call("createFolders", {
      operationId: "folders",
      sourcePath: project.sourcePath,
      path: project.main.path,
      folders: [api, sameName],
      branchName: null,
      branchMode: "reset",
    });
    if (created.status !== "created") throw new Error(created.message);
    const environmentRoot = join(project.dataDir, "worktrees", "thr_folders");
    expect(created.folders.map((folder) => folder.path)).toEqual([
      join(environmentRoot, "api"),
      expect.stringMatching(/[\\/]app-[0-9a-f]{16}$/u),
    ]);
    expect(
      created.folders.map((folder) => folder.path.startsWith(environmentRoot)),
    ).toEqual([true, true]);

    const branchName = "bb/folders-thr_folders";
    for (const [sourcePath, path] of [
      [project.sourcePath, project.main.path],
      ...created.folders.map((folder) => [folder.sourcePath, folder.path]),
    ] as const) {
      expect(
        await project.harness.experimental_call("nameBranch", {
          operationId: `name-${path}`,
          sourcePath,
          path,
          branchName,
        }),
      ).toEqual({ status: "named" });
    }
    for (const folder of created.folders) {
      expect(
        (await git(folder.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
      ).toBe(branchName);
      expect(await branchExists(folder.sourcePath, branchName)).toBe(true);
    }

    expect(
      await project.harness.experimental_call("remove", {
        operationId: "remove",
        pathKey: "thr_folders",
        path: project.main.path,
        ownedBranch: {
          name: branchName,
          repositoryPath: project.sourcePath,
          baseBranch: project.main.baseBranch,
        },
        folderBranches: created.folders.map((folder) => ({
          name: branchName,
          repositoryPath: folder.sourcePath,
          baseBranch: folder.baseBranch,
        })),
      }),
    ).toEqual(expectedRemoved());
    expect(existsSync(environmentRoot)).toBe(false);
    for (const repository of [project.sourcePath, api, sameName]) {
      expect(await branchExists(repository, branchName)).toBe(false);
      expect(
        await git(repository, "worktree", "list", "--porcelain"),
      ).not.toContain(environmentRoot);
    }
  });

  it("refuses a folder that is not a repository's top folder or repeats a repository", async ({
    onTestFinished,
  }) => {
    const project = await createProject(onTestFinished);
    const api = await project.folder("api");
    const plain = join(project.root, "folders", "notes");
    await mkdir(join(api, "nested"), { recursive: true });
    await mkdir(plain, { recursive: true });
    expect(
      await project.harness.experimental_call("listFolderRepositories", {
        paths: [api, join(api, "nested"), plain],
      }),
    ).toEqual({ paths: [api] });
    for (const [folders, message] of [
      [[join(api, "nested")], "not the top folder of a Git repository"],
      [[project.sourcePath], `same Git repository as ${project.sourcePath}`],
    ] as const) {
      expect(
        await project.harness.experimental_call("createFolders", {
          operationId: "folders",
          sourcePath: project.sourcePath,
          path: project.main.path,
          folders: [...folders],
          branchName: null,
          branchMode: "reset",
        }),
      ).toEqual({
        status: "failed",
        message: expect.stringContaining(message),
      });
    }
    expect(
      await readdir(join(project.dataDir, "worktrees", "thr_folders")),
    ).toEqual(["app", "app.completed"]);
  });

  it("removes the folder worktrees it made when another folder's worktree fails", async ({
    onTestFinished,
  }) => {
    const project = await createProject(onTestFinished);
    const api = await project.folder("api");
    const web = await project.folder("web");
    await writeFile(
      join(web, ".git", "hooks", "post-checkout"),
      "#!/bin/sh\nexit 1\n",
      {
        mode: 0o755,
      },
    );
    const created = await project.harness.experimental_call("createFolders", {
      operationId: "folders",
      sourcePath: project.sourcePath,
      path: project.main.path,
      folders: [api, web],
      branchName: "bb/failed-thr_folders",
      branchMode: "reset",
    });
    expect(created).toEqual({
      status: "failed",
      message: expect.stringContaining(`Could not make a worktree of ${web}`),
    });
    expect(
      await readdir(join(project.dataDir, "worktrees", "thr_folders")),
    ).toEqual(["app", "app.completed"]);
    // test-change-reason: fork preserves the branch of a failed Git add (see line 1425) while rolling back completed siblings
    expect(await branchExists(api, "bb/failed-thr_folders")).toBe(false);
    expect(await branchExists(web, "bb/failed-thr_folders")).toBe(true);
  });
});

describe("warm worktree handoff", () => {
  async function warmWorktree(onTestFinished: TestContext["onTestFinished"]) {
    const { sourcePath, clone, dataDir } =
      await createClonedRepository(onTestFinished);
    const harness = createHarness(dataDir);
    onTestFinished(() => harness.experimental_dispose());
    const created = await harness.experimental_call(
      "create",
      createInput({
        operationId: "create-warm",
        sourcePath: clone,
        pathKey: "env_warm-1",
        branchName: "bb/env_warm",
      }),
    );
    if (created.status !== "created") throw new Error(created.message);
    const head = (await git(created.path, "rev-parse", "HEAD")).trim();
    const base = (commit: string) => ({
      ref: "origin/main",
      commit,
      offline: false,
    });
    const claim = (
      knownBase: ReturnType<typeof base> | null = null,
      checkTimeoutMs = 15_000,
    ) => ({
      sourcePath: clone,
      path: created.path,
      placeholder: "bb/env_warm",
      base: knownBase,
      checkTimeoutMs,
    });
    const name = (toBranch: string) => ({
      path: created.path,
      fromBranch: "bb/env_warm",
      toBranch,
    });
    return {
      sourcePath,
      clone,
      harness,
      path: created.path,
      head,
      base,
      claim,
      name,
    };
  }

  it("claims a warm worktree without touching its branch, then renames the placeholder in place", async ({
    onTestFinished,
  }) => {
    const { clone, harness, path, head, base, claim, name } =
      await warmWorktree(onTestFinished);
    expect(await harness.experimental_call("claimPoolMember", claim())).toEqual(
      { status: "usable", base: base(head), head },
    );
    expect((await git(path, "branch", "--show-current")).trim()).toBe(
      "bb/env_warm",
    );
    await harness.experimental_call(
      "nameHandedOffBranch",
      name("bb/fix-login-thr_1"),
    );
    expect((await git(path, "branch", "--show-current")).trim()).toBe(
      "bb/fix-login-thr_1",
    );
    expect((await git(path, "rev-parse", "HEAD")).trim()).toBe(head);
    expect(await branchExists(clone, "bb/env_warm")).toBe(false);
    expect(await readFile(`${path}.completed`, "utf8")).toBe(
      "bb/fix-login-thr_1\n",
    );
  });

  it("fetches a remote base commit that has not been fetched yet, accepts a warm worktree behind it, and moves it forward in the same claim", async ({
    onTestFinished,
  }) => {
    const { sourcePath, clone, harness, path, head, base, claim } =
      await warmWorktree(onTestFinished);
    const upstream = await commitIn(sourcePath, "upstream.txt");
    expect(await harness.experimental_call("claimPoolMember", claim())).toEqual(
      { status: "usable", base: base(upstream), head },
    );
    expect((await git(path, "rev-parse", "HEAD")).trim()).toBe(upstream);
    expect((await git(path, "branch", "--show-current")).trim()).toBe(
      "bb/env_warm",
    );
    expect((await readFile(join(path, "upstream.txt"), "utf8")).trimEnd()).toBe(
      "upstream.txt",
    );
    expect(await git(path, "status", "--porcelain")).toBe("");
    expect(
      await harness.experimental_call("refreshPoolBase", {
        sourcePath: clone,
        memberPaths: [path],
      }),
    ).toEqual({
      status: "refreshed",
      ref: "origin/main",
      commit: upstream,
      members: [{ path, head: upstream, branch: "bb/env_warm", onBase: true }],
    });
  });

  it("gives the fast-forward time of its own instead of the check's time limit", async ({
    onTestFinished,
  }) => {
    const { sourcePath, clone, harness, path, head, base, claim } =
      await warmWorktree(onTestFinished);
    const upstream = await commitIn(sourcePath, "upstream.txt");
    await git(clone, "fetch", "--quiet", "origin");
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(deadline.signal);
    onTestFinished(() => timeout.mockRestore());
    const runGit = hostGit.runGit;
    const gitSpy = vi
      .spyOn(hostGit, "runGit")
      .mockImplementation((args, options) => {
        if (args[0] === "merge") deadline.abort();
        return runGit(args, options);
      });
    onTestFinished(() => gitSpy.mockRestore());

    expect(
      await harness.experimental_call("claimPoolMember", claim(base(upstream))),
    ).toEqual({ status: "usable", base: base(upstream), head });
    expect(deadline.signal.aborted).toBe(true);
    expect((await git(path, "rev-parse", "HEAD")).trim()).toBe(upstream);
  });

  it("gives up on a check that runs out of time and leaves the warm worktree where it was", async ({
    onTestFinished,
  }) => {
    const { sourcePath, harness, path, head, claim } =
      await warmWorktree(onTestFinished);
    await commitIn(sourcePath, "upstream.txt");
    const commonDir = (
      await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")
    ).trim();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = withGitRefMutationLock(commonDir, () => held);
    onTestFinished(async () => {
      release();
      await holding;
    });
    const started = Date.now();
    expect(
      await harness.experimental_call("claimPoolMember", claim(null, 300)),
    ).toEqual({ status: "timed-out" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await git(path, "rev-parse", "HEAD")).trim()).toBe(head);
    expect((await git(path, "branch", "--show-current")).trim()).toBe(
      "bb/env_warm",
    );
  });

  it("reports a project folder that is gone or is not a git repository", async ({
    onTestFinished,
  }) => {
    const { clone, harness, path } = await warmWorktree(onTestFinished);
    expect(
      await harness.experimental_call("refreshPoolBase", {
        sourcePath: `${clone}-missing`,
        memberPaths: [path],
      }),
    ).toEqual({ status: "no-repository" });
    const plain = `${clone}-plain`;
    await mkdir(plain);
    expect(
      await harness.experimental_call("refreshPoolBase", {
        sourcePath: plain,
        memberPaths: [],
      }),
    ).toEqual({ status: "no-repository" });
  });

  it("refuses a warm worktree that is not on the base after the base was rewritten", async ({
    onTestFinished,
  }) => {
    const { sourcePath, clone, harness, path, base, claim } =
      await warmWorktree(onTestFinished);
    await git(sourcePath, "checkout", "--orphan", "rewritten");
    const rewritten = await commitIn(sourcePath, "rewritten.txt");
    await git(sourcePath, "branch", "-f", "main", rewritten);
    await git(sourcePath, "checkout", "main");
    const refreshed = await harness.experimental_call("refreshPoolBase", {
      sourcePath: clone,
      memberPaths: [path],
    });
    if (refreshed.status !== "refreshed") throw new Error("Expected a refresh");
    expect(refreshed.commit).toBe(rewritten);
    expect(refreshed.members[0]?.onBase).toBe(false);
    expect(
      await harness.experimental_call(
        "claimPoolMember",
        claim(base(rewritten)),
      ),
    ).toEqual({
      status: "refused",
      base: base(rewritten),
      reason: "it is not on origin/main",
    });
  });

  it("falls back to the last fetched base when the remote cannot be reached", async ({
    onTestFinished,
  }) => {
    const { clone, harness, head, claim } = await warmWorktree(onTestFinished);
    await git(clone, "remote", "set-url", "origin", `${clone}-missing`);
    expect(await harness.experimental_call("claimPoolMember", claim())).toEqual(
      {
        status: "usable",
        base: { ref: "origin/main", commit: head, offline: true },
        head,
      },
    );
  });

  it("refuses a warm worktree that sits on another branch while its placeholder still exists", async ({
    onTestFinished,
  }) => {
    const { harness, path, head, base, claim } =
      await warmWorktree(onTestFinished);
    await git(path, "switch", "-c", "someone-elses");
    expect(
      await harness.experimental_call("claimPoolMember", claim(base(head))),
    ).toEqual({
      status: "refused",
      base: base(head),
      reason: "it was used on someone-elses",
    });
  });

  it("removes the branch a handoff renamed to, even when the recorded branch is still the placeholder", async ({
    onTestFinished,
  }) => {
    const { clone, harness, path, name } = await warmWorktree(onTestFinished);
    await harness.experimental_call(
      "nameHandedOffBranch",
      name("bb/interrupted-thr_4"),
    );
    const removed = await harness.experimental_call("remove", {
      operationId: "remove-interrupted",
      pathKey: "env_warm-1",
      path,
      ownedBranch: {
        name: "bb/env_warm",
        repositoryPath: clone,
        baseBranch: "origin/main",
      },
      folderBranches: [],
    });
    expect(removed).toEqual(expectedRemoved());
    expect(await branchExists(clone, "bb/interrupted-thr_4")).toBe(false);
    expect(await branchExists(clone, "bb/env_warm")).toBe(false);
  });

  it("restores an unused checkout that left its placeholder, and keeps it", async ({
    onTestFinished,
  }) => {
    const { clone, harness, path } = await warmWorktree(onTestFinished);
    await git(path, "branch", "-m", "bb/env_warm", "bb/orphan-thr_5");
    expect(
      await harness.experimental_call("restorePoolMember", {
        sourcePath: clone,
        path,
        placeholder: "bb/env_warm",
      }),
    ).toEqual({ status: "restored" });
    expect((await git(path, "branch", "--show-current")).trim()).toBe(
      "bb/env_warm",
    );
    expect(await branchExists(clone, "bb/orphan-thr_5")).toBe(false);
  });

  it("puts the placeholder back on a checkout that was used, so removal owns that branch", async ({
    onTestFinished,
  }) => {
    const { clone, harness, path } = await warmWorktree(onTestFinished);
    await git(path, "branch", "-m", "bb/env_warm", "bb/used-thr_6");
    await commitIn(path, "work.txt");
    expect(
      await harness.experimental_call("restorePoolMember", {
        sourcePath: clone,
        path,
        placeholder: "bb/env_warm",
      }),
    ).toEqual({ status: "used", branch: "bb/used-thr_6" });
    expect(await branchExists(clone, "bb/used-thr_6")).toBe(false);
    expect((await git(path, "branch", "--show-current")).trim()).toBe(
      "bb/env_warm",
    );
  });

  it("answers busy quickly instead of waiting behind a git ref update", async ({
    onTestFinished,
  }) => {
    const { harness, path, head, base, claim } =
      await warmWorktree(onTestFinished);
    const commonDir = (
      await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")
    ).trim();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = withGitRefMutationLock(commonDir, () => held);
    onTestFinished(async () => {
      release();
      await holding;
    });
    const started = Date.now();
    expect(
      await harness.experimental_call("claimPoolMember", claim(base(head))),
    ).toEqual({ status: "busy", base: base(head) });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
