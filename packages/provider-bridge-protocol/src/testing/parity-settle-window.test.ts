import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { threadEventSchema, type ThreadEvent } from "@bb/domain";
import type { spawnHostProcess } from "@bb/process-utils";
import { replayRecording } from "./parity.js";

const spawnControl = vi.hoisted(() => ({
  factory: null as (() => unknown) | null,
}));

vi.mock("@bb/process-utils", () => ({
  spawnHostProcess: () => {
    if (spawnControl.factory === null) {
      throw new Error("controlled bridge factory is not set");
    }
    return spawnControl.factory() as ReturnType<typeof spawnHostProcess>;
  },
}));

function writeLane(
  dir: string,
  direction: "runtime→bridge" | "bridge→runtime",
  entries: ReadonlyArray<{ seq: number; line: string }>,
): void {
  writeFileSync(
    join(
      dir,
      `${direction}${direction === "bridge→runtime" ? ".current" : ""}.ndjson`,
    ),
    `${entries
      .map((entry) =>
        JSON.stringify({
          ts: entry.seq,
          run: 1,
          seq: entry.seq,
          dir: direction,
          line: entry.line,
        }),
      )
      .join("\n")}\n`,
  );
}

function delta(events: readonly ThreadEvent[]): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    method: "thread/delta",
    params: { events },
  })}\n`;
}

class ControlledBridge extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly order: string[] = [];
  readonly prefix: readonly ThreadEvent[];
  readonly tail: readonly ThreadEvent[];
  readonly extra: readonly ThreadEvent[];
  stdinEnded = false;
  pid = 4321;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(
    prefix: readonly ThreadEvent[],
    tail: readonly ThreadEvent[],
    extra: readonly ThreadEvent[],
  ) {
    super();
    this.prefix = prefix;
    this.tail = tail;
    this.extra = extra;
    this.stdin.setEncoding("utf8").on("data", (chunk: string) => {
      for (const line of chunk.split("\n").filter(Boolean)) {
        const message = JSON.parse(line) as {
          id?: string | number;
          method?: string;
        };
        if (message.method === "initialize") {
          this.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`,
          );
        } else if (message.method === "thread/start") {
          this.stdout.write(delta(this.prefix));
          this.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`,
          );
          setTimeout(() => {
            this.stdout.write(delta(this.tail));
            setTimeout(() => {
              if (this.stdinEnded) {
                this.order.push("extra-after-end");
                return;
              }
              this.order.push("extra");
              this.stdout.write(delta(this.extra));
            }, 40);
          }, 100);
        }
      }
    });
    this.stdin.on("end", () => {
      this.stdinEnded = true;
      this.order.push("stdin.end");
      this.exitCode = 0;
      this.stdout.end();
      this.stderr.end();
      this.emit("exit", 0, null);
    });
  }
}

it("waits for an unplanned bridge record delivered inside the settle window (test-change-reason: keep the late planned tail and unplanned extra observable across the 60ms quiet boundary under controlled time)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bb-parity-settle-window-test-"));
  const identity = {
    threadId: "thr_test",
    providerThreadId: "provider_test",
  } as const;
  const scope = { kind: "turn", turnId: "turn_test" } as const;
  const prefix: ThreadEvent[] = [
    { type: "turn/started", ...identity, scope },
    {
      type: "item/started",
      ...identity,
      scope,
      item: { type: "agentMessage", id: "item_test", text: "" },
    },
  ];
  const tail: ThreadEvent[] = [
    {
      type: "item/completed",
      ...identity,
      scope,
      item: { type: "agentMessage", id: "item_test", text: "done" },
    },
    { type: "turn/completed", ...identity, scope, status: "completed" },
  ];
  const extra: ThreadEvent[] = [
    {
      type: "thread/contextWindowUsage/updated",
      ...identity,
      scope: { kind: "thread" },
      contextWindowUsage: {
        usedTokens: 42,
        modelContextWindow: 1_000,
        estimated: false,
      },
    },
  ];
  let child: ControlledBridge | undefined;
  try {
    writeLane(dir, "runtime→bridge", [
      {
        seq: 1,
        line: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "thread/start",
          params: {},
        }),
      },
    ]);
    writeLane(dir, "bridge→runtime", [
      { seq: 1.1, line: delta(prefix).trimEnd() },
      { seq: 1.2, line: delta(tail).trimEnd() },
    ]);
    spawnControl.factory = () => {
      child = new ControlledBridge(prefix, tail, extra);
      return child;
    };
    vi.useFakeTimers();
    const runPromise = replayRecording({
      recordingDir: dir,
      providerId: "test-provider",
      bridge: { command: "controlled", args: [], cwd: dir, env: {} },
      createAssembler: () => ({
        assembleMessage: (message) => {
          const params = message.params;
          if (
            typeof params !== "object" ||
            params === null ||
            !("events" in params)
          ) {
            return [];
          }
          return threadEventSchema.array().parse(params.events);
        },
      }),
      planFromCurrentLane: true,
      settleMs: 60,
      drainMs: 0,
      timeoutMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(200);
    const run = await runPromise;
    expect(
      child?.order,
      "the bridge closed stdin before the unplanned record arrived",
    ).toEqual(["extra", "stdin.end"]);
    expect(run.stalls).toEqual([]);
    expect(run.grammarViolations).toEqual([]);
    expect(run.events).toEqual([...prefix, ...tail, ...extra]);
  } finally {
    spawnControl.factory = null;
    vi.clearAllTimers();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
