import {
  mkdtempSync,
  readSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryObjects } from "node:v8";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { codexMcpConfigSignature } from "./mcp-config-signature.js";

type StalledOperation = "open" | "stat" | "read" | "close";

const realSetTimeout = globalThis.setTimeout;
const realSetImmediate = globalThis.setImmediate;
const realPerformanceNow = performance.now.bind(performance);

const io = vi.hoisted(() => ({
  configPath: "",
  stalls: new Map<
    string,
    { operation: StalledOperation; gate: Promise<void> }
  >(),
  opens: new Map<string, number>(),
  reads: new Map<string, number>(),
  closes: new Map<string, number>(),
  stalledAt: new Set<string>(),
  overdue: { path: null as string | null, blockMs: 0, clockSetBackMs: 0 },
  wallClockOffsetMs: 0,
}));

function blockEventLoop(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (path: string, flags: number) => {
    io.opens.set(path, (io.opens.get(path) ?? 0) + 1);
    if (path !== io.configPath) {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    }
    const overdue = path === io.overdue.path;
    const stall = io.stalls.get(path);
    if (stall?.operation === "open") {
      io.stalledAt.add(path);
      await stall.gate;
    }
    const handle = await actual.open(path, flags);
    const gated =
      <T>(operation: StalledOperation, run: () => Promise<T>) =>
      async (): Promise<T> => {
        if (stall?.operation === operation) {
          io.stalledAt.add(path);
          await stall.gate;
        }
        return run();
      };
    return {
      stat: gated("stat", () => handle.stat()),
      read: async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => {
        io.reads.set(path, (io.reads.get(path) ?? 0) + 1);
        if (overdue) {
          blockEventLoop(io.overdue.blockMs);
          io.wallClockOffsetMs = -io.overdue.clockSetBackMs;
          const bytesRead = readSync(
            handle.fd,
            buffer,
            offset,
            length,
            position,
          );
          return { bytesRead, buffer };
        }
        return gated("read", () =>
          handle.read(buffer, offset, length, position),
        )();
      },
      close: async () => {
        if (overdue) {
          void handle.close();
        } else {
          await gated("close", () => handle.close())();
        }
        io.closes.set(path, (io.closes.get(path) ?? 0) + 1);
      },
    };
  };
  return { ...actual, open };
});

const DEADLINE_MS = 300;
const SHORT_CIRCUIT_MACROTASK_CEILING = 50;

let rootDir: string;
let configPath: string;
let releases: Array<() => void>;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "bb-codex-mcp-stall-"));
  configPath = join(rootDir, "config.toml");
  writeFileSync(configPath, "a = 1\n");
  io.configPath = configPath;
  releases = [];
  io.stalls.clear();
  io.opens.clear();
  io.reads.clear();
  io.closes.clear();
  io.stalledAt.clear();
  io.overdue.path = null;
  io.overdue.clockSetBackMs = 0;
  io.wallClockOffsetMs = 0;
});

afterEach(() => {
  performance.now = realPerformanceNow;
  vi.useRealTimers();
  io.stalls.clear();
  for (const release of releases) {
    release();
  }
  rmSync(rootDir, { recursive: true, force: true });
});

function stall(operation: StalledOperation): () => void {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  io.stalls.set(configPath, { operation, gate });
  releases.push(release);
  return release;
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  message = `condition not met within ${timeoutMs} ms`,
): Promise<void> {
  const startedAt = Date.now();
  while (!(await condition())) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(message);
    }
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
}

async function afterMacrotaskTurns(
  turns: number,
  stop: { done: boolean },
): Promise<"macrotask-ceiling"> {
  for (let turn = 0; turn < turns && !stop.done; turn += 1) {
    await new Promise<void>((resolve) => {
      realSetImmediate(resolve);
    });
  }
  return "macrotask-ceiling";
}

async function withControlledDeadlineClock(
  run: (clock: { advance: (ms: number) => void }) => Promise<void>,
): Promise<void> {
  let nowMs = 1_000;
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  performance.now = () => nowMs;
  try {
    await run({
      advance(ms: number) {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
      },
    });
  } finally {
    performance.now = realPerformanceNow;
    vi.useRealTimers();
  }
}

const signature = () =>
  codexMcpConfigSignature({
    cwd: rootDir,
    env: { CODEX_HOME: rootDir },
    deadlineMs: DEADLINE_MS,
  });

it.each<StalledOperation>(["open", "stat", "read", "close"])(
  "returns a changed signature by the deadline when %s stalls, starts no second read of a stalled config, and recovers once it completes",
  async (operation) => {
    await withControlledDeadlineClock(async (clock) => {
      const healthy = await signature();
      expect(healthy).not.toContain("unhashed:");
      const release = stall(operation);
      io.opens.clear();

      let stalledSettled = false;
      const stalledPromise = signature().finally(() => {
        stalledSettled = true;
      });
      await waitFor(() => io.stalledAt.has(configPath));
      clock.advance(DEADLINE_MS - 1);
      await Promise.resolve();
      expect(stalledSettled).toBe(false);

      clock.advance(1);
      const stalled = await stalledPromise;
      expect(stalled).toMatch(/^unhashed:/);

      clock.advance(1);
      const whileStalled = await signature();
      expect(whileStalled).toContain("unhashed:");
      expect(whileStalled).not.toBe(stalled);
      expect(io.opens.get(configPath)).toBe(1);

      io.stalls.delete(configPath);
      release();
      await waitFor(() => (io.closes.get(configPath) ?? 0) >= 2);
      await waitFor(async () => (await signature()) === healthy);
      expect(await signature()).toBe(healthy);
    });
  },
  30_000,
);

it("keeps one read of a stalled shared config open across workspaces, and recovers in each once it completes", async () => {
  await withControlledDeadlineClock(async (clock) => {
    const workspaces = ["one", "two", "three"].map((name) =>
      mkdtempSync(join(rootDir, `${name}-`)),
    );
    const signatureIn = (cwd: string) =>
      codexMcpConfigSignature({
        cwd,
        env: { CODEX_HOME: rootDir },
        deadlineMs: DEADLINE_MS,
      });
    const healthy = await Promise.all(workspaces.map(signatureIn));
    for (const value of healthy) {
      expect(value).not.toContain("unhashed:");
    }
    const release = stall("read");
    io.opens.clear();
    io.closes.clear();

    const stalledPromise = Promise.all(workspaces.map(signatureIn));
    await waitFor(() => io.stalledAt.has(configPath));
    clock.advance(DEADLINE_MS);
    const stalled = await stalledPromise;

    clock.advance(1);
    const again = await Promise.all(workspaces.map(signatureIn));

    for (const value of [...stalled, ...again]) {
      expect(value).toContain("unhashed:");
    }
    expect(io.opens.get(configPath)).toBe(1);
    expect(io.closes.get(configPath) ?? 0).toBe(0);

    io.stalls.delete(configPath);
    release();
    await waitFor(() => (io.closes.get(configPath) ?? 0) >= 1);
    await new Promise((resolve) => realSetTimeout(resolve, 100));
    expect(io.opens.get(configPath)).toBe(1);
    await waitFor(async () => {
      const current = await Promise.all(workspaces.map(signatureIn));
      return current.every((value, index) => value === healthy[index]);
    });
    expect(await Promise.all(workspaces.map(signatureIn))).toEqual(healthy);
    await waitFor(() => io.closes.get(configPath) === io.opens.get(configPath));
  });
}, 30_000);

it("stops waiting on a stalled config once its read is past the deadline, so repeated calls return at once and retain nothing", async () => {
  await withControlledDeadlineClock(async (clock) => {
    const healthy = await signature();
    expect(healthy).not.toContain("unhashed:");

    const release = stall("open");
    io.opens.clear();
    io.reads.clear();

    const stalledPromise = signature();
    await waitFor(() => io.stalledAt.has(configPath));
    clock.advance(DEADLINE_MS + 1);
    expect(await stalledPromise).toMatch(/^unhashed:/);

    const opensBeforeLoop = io.opens.get(configPath) ?? 0;
    const readsBeforeLoop = io.reads.get(configPath) ?? 0;
    expect(opensBeforeLoop).toBe(1);
    expect(readsBeforeLoop).toBe(0);

    const livePromises = () => queryObjects(Promise, { format: "count" });
    const collectPostDeadlineBatch = async (
      calls: number,
    ): Promise<string[]> => {
      const stop = { done: false };
      let winner:
        | { kind: "batch"; values: string[] }
        | { kind: "macrotask-ceiling" }
        | null = null;
      const race = Promise.race([
        Promise.all(Array.from({ length: calls }, () => signature())).then(
          (values) => ({ kind: "batch" as const, values }),
        ),
        afterMacrotaskTurns(SHORT_CIRCUIT_MACROTASK_CEILING, stop).then(
          (kind) => ({ kind }),
        ),
      ])
        .then((outcome) => {
          winner = outcome;
        })
        .finally(() => {
          stop.done = true;
        });

      await waitFor(
        () => winner !== null,
        10_000,
        `expected ${calls} post-deadline signature calls to settle within 10 s`,
      );
      await race;
      await new Promise<void>((resolve) => {
        realSetImmediate(resolve);
      });
      expect(
        winner?.kind,
        `expected ${calls} post-deadline signature calls to settle before ${SHORT_CIRCUIT_MACROTASK_CEILING} macrotask turns`,
      ).toBe("batch");
      return winner?.kind === "batch" ? winner.values : [];
    };

    const warmupResults = await collectPostDeadlineBatch(20);
    const baseline = livePromises();
    const measuredResults = await collectPostDeadlineBatch(300);
    const retained = livePromises() - baseline;
    const results = [...warmupResults, ...measuredResults];

    expect(results).toHaveLength(320);
    expect(retained).toBeLessThan(100);
    expect(io.opens.get(configPath)).toBe(opensBeforeLoop);
    expect(io.reads.get(configPath) ?? 0).toBe(readsBeforeLoop);
    expect(new Set(results).size).toBe(results.length);
    for (const result of results) {
      expect(result).toContain(`${configPath}=unhashed:`);
    }

    io.stalls.delete(configPath);
    release();
    await waitFor(() => (io.closes.get(configPath) ?? 0) >= 1);
    await waitFor(async () => (await signature()) === healthy);
    expect(await signature()).toBe(healthy);
  });
}, 30_000);

it("gives concurrent healthy calls from different workspaces the same signature as a lone call", async () => {
  const workspaces = ["one", "two", "three"].map((name) =>
    mkdtempSync(join(rootDir, `${name}-`)),
  );
  const signatureIn = (cwd: string) =>
    codexMcpConfigSignature({
      cwd,
      env: { CODEX_HOME: rootDir },
      deadlineMs: DEADLINE_MS,
    });
  await withControlledDeadlineClock(async () => {
    const alone: string[] = [];
    for (const workspace of workspaces) {
      alone.push(await signatureIn(workspace));
    }

    const concurrent = await Promise.all(workspaces.map(signatureIn));

    expect(concurrent).toEqual(alone);
    expect(concurrent.join("\n")).not.toContain("unhashed:");
  });
}, 30_000);

it("reads a config again for a caller that arrives while an earlier read is in flight", async () => {
  await withControlledDeadlineClock(async () => {
    const release = stall("read");
    const first = signature();
    await waitFor(() => io.stalledAt.has(configPath));
    writeFileSync(configPath, "a = 22\n");
    const second = signature();
    io.stalls.delete(configPath);
    release();

    const [before, after] = await Promise.all([first, second]);

    expect(after).not.toMatch(/unhashed:/);
    expect(after).not.toBe(before);
    expect(after).toBe(await signature());
    expect(io.opens.get(configPath)).toBe(3);
  });
}, 30_000);

it("ignores a digest that arrives after the deadline", async () => {
  await withControlledDeadlineClock(async (clock) => {
    const release = stall("read");
    const latePromise = signature();
    await waitFor(() => io.stalledAt.has(configPath));

    clock.advance(DEADLINE_MS);
    const late = await latePromise;
    expect(late).toMatch(/^unhashed:/);

    io.stalls.delete(configPath);
    release();
    await waitFor(() => (io.closes.get(configPath) ?? 0) >= 1);
  });
}, 30_000);

it("stops reading an abandoned config soon after the deadline", async () => {
  truncateSync(configPath, 8 * 2 ** 30);
  await withControlledDeadlineClock(async (clock) => {
    const release = stall("read");
    const abandoned = signature();
    await waitFor(() => io.stalledAt.has(configPath));

    clock.advance(DEADLINE_MS + 1);
    expect(await abandoned).toMatch(/^unhashed:/);

    io.stalls.delete(configPath);
    release();
    await waitFor(() => (io.closes.get(configPath) ?? 0) >= 1);
    expect(io.reads.get(configPath)).toBe(1);
  });
}, 30_000);

it.each([
  ["a steady wall clock", 0],
  ["a wall clock set back 5 s", 5_000],
])(
  "treats a digest that completes after the deadline as changed even when the timer has not run yet, with %s",
  async (_label, clockSetBackMs) => {
    let healthy = "";
    await withControlledDeadlineClock(async () => {
      healthy = await signature();
    });
    expect(healthy).not.toContain("unhashed:");
    const realNow = Date.now.bind(Date);
    const now = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + io.wallClockOffsetMs);
    io.overdue.path = configPath;
    io.overdue.blockMs = DEADLINE_MS + 100;
    io.overdue.clockSetBackMs = clockSetBackMs;

    try {
      const overdue = await signature();

      expect(overdue).toMatch(/^unhashed:/);
      expect(overdue).not.toBe(healthy);
      await waitFor(() => (io.closes.get(configPath) ?? 0) >= 2);
    } finally {
      now.mockRestore();
    }
  },
  30_000,
);
