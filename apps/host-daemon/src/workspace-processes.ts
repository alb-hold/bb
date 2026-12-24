import { mapFilesConcurrently } from "@bb/file-transfer";
import { execHostFile } from "@bb/process-utils";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";

const LSOF_MAX_BUFFER = 64 * 1024 * 1024;

function missing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ESRCH")
  );
}

async function canonicalPath(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch (error) {
    if (!missing(error)) throw error;
    const parent = path.dirname(value);
    if (parent === value) throw error;
    return path.join(await canonicalPath(parent), path.basename(value));
  }
}

function stripDeletedSuffix(value: string): string {
  return value.replace(/ \(deleted\)$/, "");
}

function underWorkspace(value: string, workspace: string): boolean {
  const normalized = value.replace(/ \(deleted\)$/, "");
  return [value, normalized].some(
    (candidate) =>
      candidate === workspace || candidate.startsWith(workspace + path.sep),
  );
}

function referencesWorkspace(value: string, workspace: string): boolean {
  let offset = value.indexOf(workspace);
  while (offset >= 0) {
    const before = value[offset - 1];
    const after = value[offset + workspace.length];
    if (
      (before === undefined || /[\s\0="':]/.test(before)) &&
      (after === undefined || /[\s\0/"']/.test(after))
    )
      return true;
    offset = value.indexOf(workspace, offset + 1);
  }
  return false;
}

function separateUnreadableProcesses(
  pids: number[],
  unreadablePids: number[],
  metadataTies: Set<number>,
  parents: Map<number, number>,
): { unreadablePids: number[]; unrelatedUnreadablePids?: number[] } {
  const tied = new Set([
    ...pids,
    ...unreadablePids.filter((pid) => metadataTies.has(pid)),
  ]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, parent] of parents) {
      if (tied.has(parent) && !tied.has(pid)) {
        tied.add(pid);
        changed = true;
      }
    }
  }
  const unrelatedUnreadablePids = unreadablePids.filter((pid) => !tied.has(pid));
  return {
    unreadablePids: unreadablePids.filter((pid) => tied.has(pid)),
    ...(unrelatedUnreadablePids.length > 0 ? { unrelatedUnreadablePids } : {}),
  };
}

type AncestorResolve =
  | { ok: true; path: string }
  | { ok: false; reason: "missing" | "unreadable" };

const DATA_VOLUME_PREFIX = "/System/Volumes/Data";

const LSOF_NON_FILESYSTEM_TYPES = new Set([
  "unix",
  "IPv4",
  "IPv6",
  "PIPE",
  "KQUEUE",
  "systm",
]);

const LSOF_FILESYSTEM_TYPES = new Set([
  "REG",
  "DIR",
  "LINK",
  "VREG",
  "VDIR",
  "VLINK",
  "FIFO",
  "CHR",
  "BLK",
]);

function isNonFilesystemLsofType(type: string | undefined): boolean {
  return type !== undefined && LSOF_NON_FILESYSTEM_TYPES.has(type);
}

function isKnownFilesystemLsofType(type: string | undefined): boolean {
  return type !== undefined && LSOF_FILESYSTEM_TYPES.has(type);
}

function nonFilesystemEntryIsOutsideWithoutInspection(
  value: string,
  lsofType: string | undefined,
): boolean {
  if (!isNonFilesystemLsofType(lsofType)) return false;
  const name = stripDeletedSuffix(value);
  if (name.length === 0) return true;
  if (name.startsWith("/")) return false;
  if (name.startsWith("->")) return true;
  if (/^0x[0-9a-fA-F]+$/.test(name)) return true;
  if (lsofType === "unix") return false;
  return true;
}

function isIgnorableUnixLsofName(value: string): boolean {
  const name = stripDeletedSuffix(value);
  if (name.length === 0) return true;
  if (name.startsWith("->")) return true;
  if (/^0x[0-9a-fA-F]+$/.test(name)) return true;
  if (name.startsWith("[ctl")) return true;
  if (/^count=/.test(name)) return true;
  return false;
}

function isRelativeUnixBindPath(
  value: string,
  lsofType: string | undefined,
): boolean {
  if (lsofType !== "unix") return false;
  const name = stripDeletedSuffix(value);
  if (isIgnorableUnixLsofName(value)) return false;
  if (name.startsWith("/")) return false;
  return true;
}

const WORKSPACE_SOCKET_FIND_MAX_BUFFER_BYTES = 1024 * 1024;
const WORKSPACE_SOCKET_FIND_TIMEOUT_MS = 15_000;

function workspaceSocketFindTimeoutMs(): number {
  const raw = process.env.BB_WS_SOCKET_FIND_TIMEOUT_MS;
  if (raw != null && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return WORKSPACE_SOCKET_FIND_TIMEOUT_MS;
}

let inspectSocketFindCalls = 0;
let inspectSocketFindMs: number | null = null;

function resetInspectSocketFindDiagnostics(): void {
  inspectSocketFindCalls = 0;
  inspectSocketFindMs = null;
}

type WorkspaceSocketList =
  | { status: "ok"; paths: readonly string[] }
  | { status: "unreadable" };

class WorkspaceSocketIndex {
  private readonly lists = new Map<string, Promise<WorkspaceSocketList>>();

  private async loadRoot(root: string): Promise<WorkspaceSocketList> {
    inspectSocketFindCalls += 1;
    const started = Date.now();
    try {
      const result = await execHostFile(
        "find",
        ["-P", root, "-type", "s"],
        {
          maxBuffer: WORKSPACE_SOCKET_FIND_MAX_BUFFER_BYTES,
          timeout: workspaceSocketFindTimeoutMs(),
        },
      );
      const elapsed = Date.now() - started;
      inspectSocketFindMs =
        inspectSocketFindMs === null ? elapsed : inspectSocketFindMs + elapsed;
      const paths = result.stdout
        .split("\n")
        .filter((line) => line.length > 0);
      return { status: "ok", paths };
    } catch {
      const elapsed = Date.now() - started;
      inspectSocketFindMs =
        inspectSocketFindMs === null ? elapsed : inspectSocketFindMs + elapsed;
      return { status: "unreadable" };
    }
  }

  private listForRoot(root: string): Promise<WorkspaceSocketList> {
    const normalized = path.normalize(root);
    let pending = this.lists.get(normalized);
    if (pending === undefined) {
      pending = this.loadRoot(normalized);
      this.lists.set(normalized, pending);
    }
    return pending;
  }

  async suffixMatch(
    workspaceCanonical: string,
    workspaceArg: string,
    relativeName: string,
  ): Promise<"yes" | "no" | "unreadable"> {
    const resolved = resolveRelativeUnixBindSuffix(relativeName);
    if (resolved.kind === "unreadable") return "unreadable";
    const suffix = resolved.suffix;
    const roots = new Set<string>([
      path.normalize(workspaceCanonical),
      path.normalize(workspaceArg),
    ]);
    for (const root of roots) {
      const list = await this.listForRoot(root);
      if (list.status === "unreadable") return "unreadable";
      for (const line of list.paths) {
        if (socketPathMatchesSuffix(line, root, suffix)) return "yes";
      }
    }
    return "no";
  }
}

export type RelativeUnixBindSuffixResolution =
  | { kind: "suffix"; suffix: string }
  | { kind: "unreadable" };

export function resolveRelativeUnixBindSuffix(
  relativeName: string,
): RelativeUnixBindSuffixResolution {
  const name = stripDeletedSuffix(relativeName);
  if (name.length === 0) return { kind: "unreadable" };
  if (name.includes("\n")) return { kind: "unreadable" };
  if (name.includes("\0")) return { kind: "unreadable" };
  if (name.includes("\\")) return { kind: "unreadable" };
  let rest = name;
  if (rest.startsWith("./")) rest = rest.slice(2);
  if (rest.length === 0) return { kind: "unreadable" };
  const parts = rest.split("/").filter((part) => part.length > 0);
  for (const part of parts) {
    if (part === "..") return { kind: "unreadable" };
  }
  const normalizedParts = parts.filter((part) => part !== ".");
  if (normalizedParts.length === 0) return { kind: "unreadable" };
  return { kind: "suffix", suffix: `/${normalizedParts.join("/")}` };
}

function socketPathMatchesSuffix(
  candidate: string,
  root: string,
  suffix: string,
): boolean {
  const normalizedRoot = path.normalize(root);
  const normalizedCandidate = path.normalize(candidate);
  if (
    !normalizedCandidate.startsWith(normalizedRoot + path.sep) &&
    normalizedCandidate !== normalizedRoot
  )
    return false;
  return candidate.endsWith(suffix);
}

function normalizeLsofPathName(value: string): string {
  const stripped = stripDeletedSuffix(value);
  if (!stripped.startsWith("/")) return stripped;
  return path.normalize(stripped);
}

function isSocketStylePathName(value: string): boolean {
  const normalized = stripDeletedSuffix(value);
  if (normalized.startsWith("/")) return false;
  return normalized.startsWith("->") || normalized.includes("->");
}

function lexicalPathNames(value: string, lsofType: string | undefined): string[] {
  const normalized = normalizeLsofPathName(value);
  const names = new Set<string>([normalized]);
  const failClosed =
    lsofType === undefined || !isKnownFilesystemLsofType(lsofType);
  if (failClosed && isSocketStylePathName(value)) {
    const before = normalized.split("->")[0] ?? "";
    if (before.length > 0) names.add(normalizeLsofPathName(before));
  }
  return [...names];
}

function expandPathAliases(value: string): string[] {
  const aliases = new Set<string>([value]);
  if (value.startsWith(DATA_VOLUME_PREFIX + path.sep)) {
    aliases.add(value.slice(DATA_VOLUME_PREFIX.length) || "/");
  } else if (value === DATA_VOLUME_PREFIX) {
    aliases.add("/");
  }
  if (value.startsWith("/private/tmp" + path.sep)) {
    aliases.add("/tmp" + value.slice("/private/tmp".length));
  } else if (value === "/private/tmp") {
    aliases.add("/tmp");
  }
  if (value.startsWith("/tmp" + path.sep)) {
    aliases.add("/private/tmp" + value.slice("/tmp".length));
  } else if (value === "/tmp") {
    aliases.add("/private/tmp");
  }
  if (value.startsWith("/private/var" + path.sep)) {
    aliases.add("/var" + value.slice("/private/var".length));
  } else if (value.startsWith("/var" + path.sep)) {
    aliases.add("/private/var" + value.slice("/var".length));
  }
  return [...aliases];
}

function pathLexicallyCouldBeInWorkspace(
  value: string,
  workspaceCanonical: string,
  workspaceArg: string,
  lsofType?: string,
): boolean {
  if (nonFilesystemEntryIsOutsideWithoutInspection(value, lsofType))
    return false;
  const roots = new Set<string>();
  for (const root of [workspaceCanonical, workspaceArg]) {
    const normalizedRoot = path.normalize(root);
    roots.add(normalizedRoot);
    for (const alias of expandPathAliases(normalizedRoot)) roots.add(alias);
  }
  return lexicalPathNames(value, lsofType).some((name) => {
    if (!name.startsWith("/")) return false;
    return expandPathAliases(name).some((candidate) =>
      [...roots].some(
        (root) =>
          candidate === root || candidate.startsWith(root + path.sep),
      ),
    );
  });
}

async function resolveThroughExistingAncestor(
  value: string,
): Promise<AncestorResolve> {
  let dir = normalizeLsofPathName(value);
  const tail: string[] = [];
  while (true) {
    try {
      const root = await realpath(dir);
      const resolved =
        tail.length === 0 ? root : path.join(root, ...tail.reverse());
      return { ok: true, path: resolved };
    } catch (error) {
      if (!missing(error)) return { ok: false, reason: "unreadable" };
      tail.push(path.basename(dir));
      const parent = path.dirname(dir);
      if (parent === dir) return { ok: false, reason: "missing" };
      dir = parent;
    }
  }
}

async function classifyAbsolutePathForWorkspace(
  pathName: string,
  workspaceCanonical: string,
  workspaceArg: string,
  lsofType?: string,
): Promise<"matched" | "outside" | "unreadable"> {
  if (nonFilesystemEntryIsOutsideWithoutInspection(pathName, lsofType))
    return "outside";
  if (
    !pathLexicallyCouldBeInWorkspace(
      pathName,
      workspaceCanonical,
      workspaceArg,
      lsofType,
    )
  )
    return "outside";
  const ancestor = await resolveThroughExistingAncestor(pathName);
  if (ancestor.ok && underWorkspace(ancestor.path, workspaceCanonical))
    return "matched";
  try {
    if (underWorkspace(await canonicalPath(pathName), workspaceCanonical))
      return "matched";
  } catch {
    undefined;
  }
  return "unreadable";
}

async function classifyPathForWorkspace(
  value: string,
  workspaceCanonical: string,
  workspaceArg: string,
  socketIndex: WorkspaceSocketIndex,
  lsofType?: string,
  processCwd?: string,
): Promise<"matched" | "outside" | "unreadable"> {
  if (isRelativeUnixBindPath(value, lsofType)) {
    if (processCwd === undefined) return "unreadable";
    const relativeName = stripDeletedSuffix(value);
    const pathName = normalizeLsofPathName(
      path.resolve(processCwd, relativeName),
    );
    if (
      pathLexicallyCouldBeInWorkspace(
        pathName,
        workspaceCanonical,
        workspaceArg,
        lsofType,
      )
    ) {
      return classifyAbsolutePathForWorkspace(
        pathName,
        workspaceCanonical,
        workspaceArg,
        lsofType,
      );
    }
    const suffixMatch = await socketIndex.suffixMatch(
      workspaceCanonical,
      workspaceArg,
      relativeName,
    );
    if (suffixMatch === "yes") return "unreadable";
    if (suffixMatch === "no") return "outside";
    return "unreadable";
  }
  const pathName = normalizeLsofPathName(value);
  return classifyAbsolutePathForWorkspace(
    pathName,
    workspaceCanonical,
    workspaceArg,
    lsofType,
  );
}

function parseLsofOutput(output: string):
  | {
      ok: true;
      paths: Array<{ pid: number; path: string; type?: string }>;
      unreadablePids: number[];
      cwdByPid: Map<number, string>;
      parents: Map<number, number>;
      processCommands: Record<string, string>;
    }
  | { ok: false } {
  const paths: Array<{ pid: number; path: string; type?: string }> = [];
  const unreadablePids: number[] = [];
  const cwdByPid = new Map<number, string>();
  const parents = new Map<number, number>();
  const processCommands: Record<string, string> = {};
  let pid: number | null = null;
  let sawName = false;
  let currentType: string | undefined;
  let currentFd: string | undefined;
  const flush = () => {
    if (pid !== null && !sawName) unreadablePids.push(pid);
  };
  for (const line of output.split("\n")) {
    if (line.length === 0) continue;
    const tag = line[0];
    if (tag === "p") {
      flush();
      const next = Number(line.slice(1));
      if (!Number.isInteger(next) || next < 0) return { ok: false };
      pid = next;
      sawName = false;
      currentType = undefined;
      currentFd = undefined;
    } else if (tag === "R") {
      if (pid === null) return { ok: false };
      const parent = Number(line.slice(1));
      if (!Number.isInteger(parent) || parent < 0) return { ok: false };
      parents.set(pid, parent);
    } else if (tag === "c") {
      if (pid === null) return { ok: false };
      const command = line.slice(1);
      if (command.length > 0) processCommands[pid] = command;
    } else if (tag === "f") {
      currentType = undefined;
      currentFd = line.slice(1);
    } else if (tag === "t") {
      currentType = line.slice(1);
    } else if (tag === "n") {
      if (pid === null) return { ok: false };
      sawName = true;
      const name = line.slice(1);
      if (currentFd === "cwd") cwdByPid.set(pid, name);
      paths.push({ pid, path: name, type: currentType });
      currentFd = undefined;
    } else {
      return { ok: false };
    }
  }
  flush();
  return { ok: true, paths, unreadablePids, cwdByPid, parents, processCommands };
}

type LsofRun = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

function lsofStderrIsBenign(stderr: string): boolean {
  return stderr.trim().length === 0;
}

export function lsofRunIsTrustworthy(run: LsofRun): boolean {
  if (run.exitCode === 0) {
    return lsofStderrIsBenign(run.stderr);
  }
  if (run.exitCode === 1) {
    return run.stdout.length === 0 && lsofStderrIsBenign(run.stderr);
  }
  return false;
}

async function execLsof(
  args: readonly string[],
): Promise<LsofRun | "missing" | "failed"> {
  try {
    const result = await execHostFile("lsof", args, {
      maxBuffer: LSOF_MAX_BUFFER,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: 0,
    };
  } catch (error) {
    if (!(error instanceof Error)) return "failed";
    const code =
      "code" in error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code === "ENOENT") return "missing";
    const stdout =
      "stdout" in error && typeof error.stdout === "string"
        ? error.stdout
        : "";
    const stderr =
      "stderr" in error && typeof error.stderr === "string"
        ? error.stderr
        : "";
    const exitCode =
      typeof code === "number"
        ? code
        : typeof code === "string" && /^\d+$/.test(code)
          ? Number(code)
          : -1;
    if (exitCode < 0) return "failed";
    return { stdout, stderr, exitCode };
  }
}

interface WorkspaceProcessInspection {
  supported: boolean;
  pids: number[];
  unreadablePids: number[];
  unrelatedUnreadablePids?: number[];
  processCommands?: Record<string, string>;
}

interface Mount {
  id: string;
  device: string;
  root: string;
  mountPoint: string;
}

interface FileLocation {
  device: string;
  path: string;
}

interface MountView {
  namespace: string;
  rootMountId: string | undefined;
  workspace: FileLocation;
}

function unescapeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

export function parseMountInfo(text: string): Mount[] | null {
  const mounts: Mount[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const [id, , device, root, mountPoint] = line.split(" ");
    if (
      id === undefined ||
      !/^\d+$/.test(id) ||
      device === undefined ||
      !/^\d+:\d+$/.test(device) ||
      root === undefined ||
      mountPoint === undefined
    )
      return null;
    mounts.push({
      id,
      device,
      root: unescapeMountField(root),
      mountPoint: unescapeMountField(mountPoint),
    });
  }
  return mounts.length === 0 ? null : mounts;
}

function within(child: string, parent: string): boolean {
  return parent === "/"
    ? child.startsWith("/")
    : child === parent || child.startsWith(parent + "/");
}

export function locateInMounts(
  value: string,
  mounts: Mount[],
): FileLocation | null {
  let best: Mount | null = null;
  for (const mount of mounts)
    if (
      within(value, mount.mountPoint) &&
      (best === null || mount.mountPoint.length >= best.mountPoint.length)
    )
      best = mount;
  if (best === null) return null;
  const rest =
    best.mountPoint === "/"
      ? value === "/"
        ? ""
        : value
      : value.slice(best.mountPoint.length);
  const prefix = best.root === "/" ? "" : best.root;
  return { device: best.device, path: prefix + rest || "/" };
}

function rootMountId(mounts: Mount[]): string | undefined {
  return mounts.filter((mount) => mount.mountPoint === "/").at(-1)?.id;
}

export function mountsExposeWorkspace(
  mounts: Mount[],
  workspace: FileLocation,
): boolean {
  return mounts.some(
    (mount) =>
      mount.device === workspace.device &&
      (within(workspace.path, mount.root) ||
        within(mount.root, workspace.path)),
  );
}

async function ownMountView(workspace: string): Promise<MountView | null> {
  try {
    const namespace = await readlink("/proc/self/ns/mnt");
    if (!/^mnt:\[\d+\]$/.test(namespace)) return null;
    const mounts = parseMountInfo(
      await readFile("/proc/self/mountinfo", "utf8"),
    );
    if (mounts === null) return null;
    const location = locateInMounts(workspace, mounts);
    return location === null
      ? null
      : { namespace, rootMountId: rootMountId(mounts), workspace: location };
  } catch {
    return null;
  }
}

async function readProcessMounts(directory: string): Promise<Mount[] | null> {
  return parseMountInfo(await readFile(`${directory}/mountinfo`, "utf8"));
}

async function uninspectableAwayFromWorkspace(
  directory: string,
  view: MountView,
): Promise<boolean> {
  const mounts = await readProcessMounts(directory);
  if (mounts === null) return false;
  return (
    (view.rootMountId !== undefined &&
      rootMountId(mounts) === view.rootMountId) ||
    !mountsExposeWorkspace(mounts, view.workspace)
  );
}

async function usesWorkspaceFromOtherNamespace(
  directory: string,
  paths: string[],
  view: MountView,
): Promise<boolean | null> {
  const mounts = await readProcessMounts(directory);
  if (mounts === null) return null;
  return paths.some((value) => {
    const location = locateInMounts(value.replace(/ \(deleted\)$/, ""), mounts);
    return (
      location !== null &&
      location.device === view.workspace.device &&
      within(location.path, view.workspace.path)
    );
  });
}

async function inspectLinuxWorkspaceProcesses(
  workspacePath: string,
): Promise<WorkspaceProcessInspection> {
  const workspaceArg = path.resolve(workspacePath);
  const workspace = await canonicalPath(workspaceArg);
  const uid = process.getuid!();
  const view = await ownMountView(workspace);
  const processCommands: Record<string, string> = {};
  const metadataTies = new Set<number>();
  const parents = new Map<number, number>();
  const candidatePids = (await readdir("/proc"))
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number);

  const outcomes = await mapFilesConcurrently(
    candidatePids,
    async (pid): Promise<"uses-workspace" | "unreadable" | null> => {
      const directory = `/proc/${pid}`;
      try {
        const cmdline = await readFile(`${directory}/cmdline`, "utf8");
        if (
          referencesWorkspace(cmdline, workspace) ||
          referencesWorkspace(cmdline, workspaceArg)
        )
          metadataTies.add(pid);
      } catch {
        undefined;
      }
      try {
        const status = await readFile(`${directory}/status`, "utf8");
        const parent = status.match(/^PPid:\s+(\d+)$/m)?.[1];
        if (parent !== undefined) parents.set(pid, Number(parent));
        const command = status.match(/^Name:\s+(.+)$/m)?.[1];
        if (command) processCommands[pid] = command;
        const uids = status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m);
        if (uids === null) return "unreadable";
        if (!uids.slice(1).some((value) => Number(value) === uid)) return null;
        if (/^State:\s+[ZX]/m.test(status)) return null;

        const links = ["cwd", "root", "exe"];
        let unreadable = false;
        try {
          const descriptors = await readdir(`${directory}/fd`);
          links.push(...descriptors.map((descriptor) => `fd/${descriptor}`));
        } catch (error) {
          if (!missing(error)) unreadable = true;
        }
        const resolvedLinks: string[] = [];
        for (const link of links) {
          try {
            resolvedLinks.push(await readlink(`${directory}/${link}`));
          } catch (error) {
            if (!missing(error)) unreadable = true;
          }
        }
        let mappedPaths: string[] = [];
        try {
          const maps = await readFile(`${directory}/maps`, "utf8");
          mappedPaths = maps.split("\n").flatMap((line) => {
            const match = line.match(/^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/);
            return match === null ? [] : [match[1]!];
          });
        } catch (error) {
          if (missing(error)) throw error;
          unreadable = true;
        }

        const namespace =
          view === null
            ? null
            : await readlink(`${directory}/ns/mnt`).catch(() => null);
        if (
          view !== null &&
          namespace !== null &&
          namespace !== view.namespace
        ) {
          const uses = await usesWorkspaceFromOtherNamespace(
            directory,
            [
              ...resolvedLinks,
              ...mappedPaths.map((value) => value.replace(/\\012/g, "\n")),
            ],
            view,
          );
          if (uses === true) return "uses-workspace";
          if (uses === null) unreadable = true;
        } else if (
          resolvedLinks.some((value) => underWorkspace(value, workspace)) ||
          mappedPaths.some((value) =>
            underWorkspace(value, workspace.replace(/\n/g, "\\012")),
          )
        ) {
          return "uses-workspace";
        }

        if (unreadable) {
          if (Number(uids[2]) !== uid) return null;
          if (view !== null) {
            try {
              if (await uninspectableAwayFromWorkspace(directory, view))
                return null;
            } catch (mountError) {
              if (missing(mountError)) throw mountError;
            }
            metadataTies.add(pid);
          }
          return "unreadable";
        }
        return null;
      } catch (error) {
        if (missing(error)) {
          try {
            await stat(directory);
          } catch (gone) {
            if (missing(gone)) return null;
          }
        }
        return "unreadable";
      }
    },
  );

  const pids = candidatePids.filter(
    (_, index) => outcomes[index] === "uses-workspace",
  );
  const unreadablePids = candidatePids.filter(
    (_, index) => outcomes[index] === "unreadable",
  );
  const separated = separateUnreadableProcesses(
    pids,
    unreadablePids,
    metadataTies,
    parents,
  );
  const blockingCommands = Object.fromEntries(
    [...pids, ...separated.unreadablePids].flatMap((pid) =>
      processCommands[pid] ? [[pid, processCommands[pid]!]] : [],
    ),
  );
  return {
    supported: true,
    pids,
    ...separated,
    ...(Object.keys(blockingCommands).length > 0
      ? { processCommands: blockingCommands }
      : {}),
  };
}

async function inspectDarwinWorkspaceProcesses(
  workspacePath: string,
): Promise<{
  supported: boolean;
  pids: number[];
  unreadablePids: number[];
  unrelatedUnreadablePids?: number[];
  processCommands?: Record<string, string>;
}> {
  resetInspectSocketFindDiagnostics();
  const workspaceArg = path.resolve(workspacePath);
  const workspace = await canonicalPath(workspaceArg);
  const socketIndex = new WorkspaceSocketIndex();
  const uid = String(process.getuid!());
  const lsofFlags = ["-n", "-R", "-FpcntR"] as const;
  const cwdRun = await execLsof([
    "-a",
    "-u",
    uid,
    "-d",
    "cwd",
    ...lsofFlags,
  ]);
  if (cwdRun === "missing" || cwdRun === "failed") {
    return { supported: false, pids: [], unreadablePids: [] };
  }
  if (!lsofRunIsTrustworthy(cwdRun)) {
    return { supported: false, pids: [], unreadablePids: [] };
  }
  const filesRun = await execLsof(["-u", uid, ...lsofFlags]);
  if (filesRun === "missing" || filesRun === "failed") {
    return { supported: false, pids: [], unreadablePids: [] };
  }
  if (!lsofRunIsTrustworthy(filesRun)) {
    return { supported: false, pids: [], unreadablePids: [] };
  }
  const parsed = parseLsofOutput(`${cwdRun.stdout}\n${filesRun.stdout}`);
  if (!parsed.ok) {
    return { supported: false, pids: [], unreadablePids: [] };
  }
  const pids = new Set<number>();
  const unreadablePids = new Set<number>();
  const metadataTies = new Set<number>();
  for (const entry of parsed.paths) {
    if (
      pathLexicallyCouldBeInWorkspace(
        entry.path,
        workspace,
        workspaceArg,
        entry.type,
      )
    )
      metadataTies.add(entry.pid);
  }
  for (const [pid, command] of Object.entries(parsed.processCommands)) {
    if (
      referencesWorkspace(command, workspace) ||
      referencesWorkspace(command, workspaceArg)
    )
      metadataTies.add(Number(pid));
  }
  for (const pid of parsed.unreadablePids) {
    if (pid !== process.pid) unreadablePids.add(pid);
  }
  const pathsByPid = new Map<number, Array<{ path: string; type?: string }>>();
  for (const entry of parsed.paths) {
    if (entry.pid === process.pid) continue;
    const bucket = pathsByPid.get(entry.pid);
    const item = { path: entry.path, type: entry.type };
    if (bucket === undefined) pathsByPid.set(entry.pid, [item]);
    else bucket.push(item);
  }
  await Promise.all(
    [...pathsByPid.entries()].map(async ([pid, paths]) => {
      let matched = false;
      for (const { path: value, type } of paths) {
        const processCwd = parsed.cwdByPid.get(pid);
        const kind = await classifyPathForWorkspace(
          value,
          workspace,
          workspaceArg,
          socketIndex,
          type,
          processCwd === undefined
            ? undefined
            : stripDeletedSuffix(processCwd),
        );
        if (kind === "matched") matched = true;
        else if (kind === "unreadable") unreadablePids.add(pid);
      }
      if (matched) pids.add(pid);
    }),
  );
  const separated = separateUnreadableProcesses(
    [...pids],
    [...unreadablePids],
    metadataTies,
    parsed.parents,
  );
  const blockingCommands = Object.fromEntries(
    [...pids, ...separated.unreadablePids].flatMap((pid) =>
      parsed.processCommands[pid] ? [[pid, parsed.processCommands[pid]!]] : [],
    ),
  );
  return {
    supported: true,
    pids: [...pids].sort((left, right) => left - right),
    ...separated,
    unreadablePids: separated.unreadablePids.sort((left, right) => left - right),
    ...(Object.keys(blockingCommands).length > 0
      ? { processCommands: blockingCommands }
      : {}),
  };
}

export async function inspectWorkspaceProcesses(
  workspacePath: string,
): Promise<{
  supported: boolean;
  pids: number[];
  unreadablePids: number[];
  unrelatedUnreadablePids?: number[];
  processCommands?: Record<string, string>;
}> {
  if (process.getuid === undefined)
    return { supported: false, pids: [], unreadablePids: [] };
  try {
    await stat(workspacePath);
  } catch (error) {
    if (missing(error))
      return { supported: true, pids: [], unreadablePids: [] };
    return { supported: false, pids: [], unreadablePids: [] };
  }
  if (process.platform === "linux")
    return inspectLinuxWorkspaceProcesses(workspacePath);
  if (process.platform === "darwin")
    return inspectDarwinWorkspaceProcesses(workspacePath);
  return { supported: false, pids: [], unreadablePids: [] };
}
export function readWorkspaceSocketFindTimeoutMs(): number {
  return workspaceSocketFindTimeoutMs();
}

export function readInspectWorkspaceProcessFindDiagnostics(): {
  socketFindCalls: number;
  socketFindMs: number | null;
} {
  return {
    socketFindCalls: inspectSocketFindCalls,
    socketFindMs: inspectSocketFindMs,
  };
}
