import { execHostFile } from "@bb/process-utils";
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { inspectWorkspaceProcesses } from "./workspace-processes.js";

const actualHostProcess = vi.hoisted(() => ({
  execHostFile: null as typeof execHostFile | null,
}));

vi.mock("@bb/process-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@bb/process-utils")>();
  actualHostProcess.execHostFile = actual.execHostFile;
  return { ...actual, execHostFile: vi.fn(actual.execHostFile) };
});

const children: ChildProcess[] = [];
const directories: string[] = [];

afterEach(async () => {
  if (actualHostProcess.execHostFile !== null) {
    vi.mocked(execHostFile).mockImplementation(actualHostProcess.execHostFile);
  }
  vi.mocked(execHostFile).mockClear();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "bb-workspace-procs-"));
  directories.push(directory);
  return directory;
}

async function start(
  command: string,
  args: string[],
  cwd: string,
): Promise<number> {
  const child = spawn(command, args, { cwd, stdio: "ignore" });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return child.pid!;
}

type FakeLsofOutcome = { cwd?: string; files?: string } | Error;

function fakeLsof(outcome: FakeLsofOutcome): void {
  vi.mocked(execHostFile).mockImplementation((async (
    command: string,
    args?: readonly string[],
  ) => {
    if (command !== "lsof") {
      throw Object.assign(new Error(`unexpected command: ${command}`), {
        code: "ENOENT",
      });
    }
    if (outcome instanceof Error) {
      throw outcome;
    }
    const isCwdPass = args?.includes("cwd") ?? false;
    return {
      stdout: isCwdPass ? (outcome.cwd ?? "") : (outcome.files ?? ""),
      stderr: "",
    };
  }) as never);
}

async function withDarwinPlatform<T>(fn: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}

it.skipIf(process.platform !== "darwin")(
  "finds same-user processes whose cwd or mapped executable is inside the canonical workspace",
  async () => {
    const root = await temporaryDirectory();
    const workspace = path.join(root, "workspace");
    const sibling = path.join(root, "workspace-other");
    await mkdir(path.join(workspace, "sub"), { recursive: true });
    await mkdir(sibling);
    await copyFile(
      process.execPath,
      path.join(workspace, "node"),
      constants.COPYFILE_FICLONE,
    );
    const inside = await start("sleep", ["30"], path.join(workspace, "sub"));
    const outside = await start("sleep", ["30"], sibling);
    const mapped = await start(
      path.join(workspace, "node"),
      ["-e", "setTimeout(() => {}, 30_000)"],
      "/",
    );
    expect(root.startsWith("/private/")).toBe(false);
    const inspection = await inspectWorkspaceProcesses(workspace);
    expect(inspection.supported).toBe(true);
    expect(inspection.pids).toEqual([inside, mapped].sort((a, b) => a - b));
    expect(inspection.unreadablePids).not.toContain(outside);
  },
);

it.skipIf(process.getuid === undefined).each([
  { missing: true, cwd: false, unreadable: false, tied: false },
  { missing: false, cwd: false, unreadable: false, tied: false },
  { missing: false, cwd: false, unreadable: true, tied: false },
  { missing: false, cwd: false, unreadable: true, tied: true },
  { missing: false, cwd: true, unreadable: false, tied: false },
])(
  "inspects Darwin lsof output (missing=$missing, cwd=$cwd, unreadable=$unreadable, tied=$tied)",
  async ({ missing, cwd, unreadable, tied }) => {
    const root = await realpath(await temporaryDirectory());
    const workspace = missing ? path.join(root, "removed") : root;
    if (cwd) {
      fakeLsof({
        cwd: `p121\nfcwd\ntDIR\nn${workspace}\n`,
        files: "",
      });
    } else if (unreadable) {
      fakeLsof({
        cwd: "",
        files: tied ? `p121\nc${workspace}\n` : "p121\n",
      });
    } else {
      fakeLsof(
        Object.assign(new Error("no matches"), {
          code: 1,
          stdout: "",
          stderr: "",
        }),
      );
    }

    const inspection = await withDarwinPlatform(() =>
      inspectWorkspaceProcesses(workspace),
    );
    expect(inspection).toEqual({
      supported: true,
      pids: cwd ? [121] : [],
      unreadablePids: unreadable && tied ? [121] : [],
      ...(unreadable && !tied ? { unrelatedUnreadablePids: [121] } : {}),
      ...(unreadable && tied ? { processCommands: { "121": workspace } } : {}),
    });
    if (missing) {
      expect(execHostFile).not.toHaveBeenCalled();
    }
  },
);

it.skipIf(process.getuid === undefined)(
  "refuses rather than reporting a clean workspace when lsof is unavailable",
  async () => {
    const workspace = await realpath(await temporaryDirectory());
    fakeLsof(Object.assign(new Error("missing"), { code: "ENOENT" }));
    const inspection = await withDarwinPlatform(() =>
      inspectWorkspaceProcesses(workspace),
    );
    expect(inspection).toEqual({
      supported: false,
      pids: [],
      unreadablePids: [],
    });
  },
);

it.skipIf(process.getuid === undefined)(
  "reports matched txt holders, tied unreadable children, and separates unrelated unreadable processes",
  async () => {
    const workspace = await realpath(await temporaryDirectory());
    fakeLsof({
      cwd: "p504\nR1\nctool\nfcwd\ntDIR\nn/elsewhere\n",
      files: [
        "p504",
        "R1",
        "ctool",
        "ftxt",
        "tREG",
        `n${path.join(workspace, "bin", "tool")}`,
        "p501",
        "R504",
        "cchild",
        "p502",
        "R1",
        "cunrelated",
      ].join("\n"),
    });
    const inspection = await withDarwinPlatform(() =>
      inspectWorkspaceProcesses(workspace),
    );
    expect(inspection).toEqual({
      supported: true,
      pids: [504],
      unreadablePids: [501],
      unrelatedUnreadablePids: [502],
      processCommands: { "501": "child", "504": "tool" },
    });
  },
);
