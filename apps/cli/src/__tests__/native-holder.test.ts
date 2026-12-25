import { spawn as spawnProcess, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import readline from "node:readline";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { spawn as spawnPty } from "node-pty";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as nativeHolder from "../native-holder.js";
import {
  NativeHolderFrame,
  NativeHolderFrameDecoder,
  claimNativeHolderLaunch,
  nativeHolderPidMarkerPath,
  nativeHolderProcessIsAlive,
  encodeNativeHolderFrame,
  ignoreNativeHolderSignals,
  nativeHolderSocketPath,
  nativeHolderIsAlive,
  nativeTerminalCheck,
  nativeTerminalClosedForGood,
  formatNativeHolderBootProgress,
  type NativeHolderWaitProgress,
  openNativeHolderConnection,
  pipeNativeHolderClient,
  resolveNativeHolderSocketPath,
  runNativeHolder,
  waitForNativeHolder,
  writeNativeHolderAttachMarker,
  writeNativeHolderPidMarker,
  type NativeHolderProcess,
  type NativeTerminalCheck,
} from "../native-holder.js";
import {
  NativeBbUnreachableError,
  checkNativeTerminal,
} from "../native-terminal-check.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function socketIn(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bb-holder-"));
  tempDirs.push(dir);
  return path.join(dir, "thread.sock");
}

function writeHolderTestEvent(
  socketPath: string,
  event: string,
  fields: Record<string, number | string | null>,
): void {
  const logEvent = (
    nativeHolder as unknown as {
      logNativeHolderEvent?: (
        socketPath: string,
        event: string,
        fields: Record<string, number | string | null>,
      ) => void;
    }
  ).logNativeHolderEvent;
  expect(logEvent).toBeTypeOf("function");
  logEvent?.(socketPath, event, fields);
}

function oversizedHolderTestFields(): Record<string, number> {
  const fields: Record<string, number> = {};
  for (let index = 0; index < 30_000; index += 1) {
    fields[`field${index}`] = index;
  }
  return fields;
}

const bashSupportsPs0 =
  spawnSync("/bin/bash", [
    "-c",
    "(( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) ))",
  ]).status === 0;

function claimTestHolderMarker(
  socketPath: string,
  holderPid: number = process.pid,
  claimed?: { generation: number; token: string },
): { generation: number; token: string } {
  if (claimed !== undefined) {
    writeNativeHolderPidMarker(
      socketPath,
      holderPid,
      claimed.generation,
      claimed.token,
    );
    return claimed;
  }
  const claim = claimNativeHolderLaunch(socketPath, process.pid);
  if (claim.claimed && claim.generation !== null && claim.token !== null) {
    writeNativeHolderPidMarker(
      socketPath,
      holderPid,
      claim.generation,
      claim.token,
    );
    return { generation: claim.generation, token: claim.token };
  }
  const baseName = `${path.basename(socketPath).replace(/\.sock$/u, ".pid")}.`;
  let highest = 0;
  for (const entry of readdirSync(path.dirname(socketPath))) {
    if (!entry.startsWith(baseName)) continue;
    const suffix = entry.slice(baseName.length);
    if (!/^\d+$/u.test(suffix)) continue;
    const n = Number(suffix);
    if (n > highest) highest = n;
  }
  const prefix = socketPath.replace(/\.sock$/u, ".pid");
  const raw = readFileSync(`${prefix}.${highest}`, "utf8").trim();
  const token = raw.split(":")[2] ?? "";
  writeNativeHolderPidMarker(socketPath, holderPid, highest, token);
  return { generation: highest, token };
}

function startHolder(
  socketPath: string,
  child: NativeHolderProcess,
  reapAfterMs?: number,
  checkTerminal?: () => Promise<NativeTerminalCheck>,
  claimed?: { generation: number; token: string },
): Promise<number> {
  const marker = claimTestHolderMarker(socketPath, process.pid, claimed);
  return runNativeHolder({
    socketPath,
    holderMarkerGeneration: marker.generation,
    holderMarkerToken: marker.token,
    cwd: os.tmpdir(),
    env: { ...process.env, PS1: "" },
    ...(reapAfterMs === undefined ? {} : { reapAfterMs }),
    ...(checkTerminal === undefined
      ? {}
      : { checkTerminal, detachedCheckIntervalMs: 20 }),
    prepare: async () => child,
    spawnPty: (process, options) =>
      spawnPty(process.command, process.args, {
        name: "xterm-256color",
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: options.env,
      }),
  });
}

class Client {
  private readonly decoder = new NativeHolderFrameDecoder();
  output = "";
  exitCode: number | null = null;

  constructor(readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      for (const message of this.decoder.push(chunk)) {
        if (message.type === NativeHolderFrame.output) {
          this.output += message.payload.toString("utf8");
        } else if (message.type === NativeHolderFrame.exit) {
          this.exitCode = JSON.parse(message.payload.toString("utf8")).code;
        }
      }
    });
    socket.write(
      encodeNativeHolderFrame(
        NativeHolderFrame.resize,
        Buffer.from(JSON.stringify({ cols: 80, rows: 24 })),
      ),
    );
  }

  type(text: string): void {
    this.socket.write(
      encodeNativeHolderFrame(NativeHolderFrame.input, Buffer.from(text)),
    );
  }

  async waitFor(pattern: RegExp): Promise<RegExpMatchArray> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const match = this.output.match(pattern);
      if (match !== null) return match;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(
      `timed out waiting for ${pattern}; saw ${JSON.stringify(this.output)}`,
    );
  }
}

async function attach(socketPath: string): Promise<Client> {
  const socket = await waitForNativeHolder(socketPath, 30_000);
  if (socket === null) throw new Error("holder did not listen");
  return new Client(socket);
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function startHolderWithTick(
  socketPath: string,
  reapAfterMs: number,
  checkTerminal: () => Promise<NativeTerminalCheck>,
  tick: () => Promise<void>,
): Promise<number> {
  const marker = claimTestHolderMarker(socketPath);
  return runNativeHolder({
    socketPath,
    holderMarkerGeneration: marker.generation,
    holderMarkerToken: marker.token,
    cwd: os.tmpdir(),
    env: { ...process.env, PS1: "" },
    reapAfterMs,
    detachedCheckIntervalMs: 20,
    tick,
    tickIntervalMs: 100,
    checkTerminal,
    prepare: async () => ECHO_LOOP,
    spawnPty: (process, options) =>
      spawnPty(process.command, process.args, {
        name: "xterm-256color",
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: options.env,
      }),
  });
}

const ECHO_LOOP: NativeHolderProcess = {
  command: process.execPath,
  args: [
    "-e",
    [
      'let input = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      "  input += chunk;",
      "  for (;;) {",
      '    const end = input.indexOf("\\n");',
      "    if (end < 0) break;",
      '    const line = input.slice(0, end).replace(/\\r$/u, "");',
      "    input = input.slice(end + 1);",
      '    process.stdout.write("got:" + line + ":" + process.pid + "\\n");',
      "  }",
      "});",
      "process.stdin.on(\"end\", () => process.exit(7));",
      'process.stdout.write("started:" + process.pid + "\\n");',
    ].join(" "),
  ],
};

describe("native terminal holder", () => {
  it(
    "accepts input sent as soon as the holder reports its input reader is ready",
    async () => {
      const socketPath = socketIn();
      const held = startHolder(socketPath, ECHO_LOOP);
      const client = await attach(socketPath);
      const pid = (await client.waitFor(/started:(\d+)/u))[1];
      client.type("ready\r");
      await client.waitFor(new RegExp(`got:ready:${pid}`, "u"));
      client.type("\u0004");
      await expect(held).resolves.toBe(7);
    },
  );

  it("keeps the log at the size cap when an oversized record reaches the boundary", () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    const maxBytes = 256 * 1024;
    writeFileSync(logPath, Buffer.alloc(maxBytes - 4, 0x78));

    writeHolderTestEvent(
      socketPath,
      "boundary",
      oversizedHolderTestFields(),
    );

    expect(statSync(logPath).size).toBeLessThanOrEqual(maxBytes);
  });

  it("truncates a nearly full log before writing a fitting record", () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    const maxBytes = 256 * 1024;
    writeFileSync(logPath, Buffer.alloc(maxBytes - 10, 0x78));

    writeHolderTestEvent(socketPath, "bounded", {
      id: 1,
      detail: "x".repeat(40),
    });

    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ event: "bounded" });
    expect(statSync(logPath).size).toBeLessThanOrEqual(maxBytes);
  });

  it("keeps a competing holder from writing to the socket owner's log", async () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    const firstPtyExit: {
      current?: (event: { exitCode: number; signal?: number }) => void;
    } = {};
    let firstOwnsSocket = false;
    const firstMarker = claimTestHolderMarker(socketPath);
    const run = (
      onSocketReady?: () => void,
      onSocketClosed?: () => void,
    ): Promise<number> =>
      runNativeHolder({
        socketPath,
        holderMarkerGeneration: firstMarker.generation,
        holderMarkerToken: firstMarker.token,
        cwd: os.tmpdir(),
        env: {},
        onSocketReady,
        onSocketClosed,
        prepare: async () => ({ command: "fake", args: [] }),
        spawnPty: () => ({
          pid: 654,
          onData: () => undefined,
          onExit: (
            listener: (event: { exitCode: number; signal?: number }) => void,
          ) => {
            firstPtyExit.current = listener;
          },
          write: () => undefined,
          resize: () => undefined,
          kill: () => undefined,
        }),
      });
    const first = run(() => {
      firstOwnsSocket = true;
    }, () => {
      firstOwnsSocket = false;
    });
    const firstSignalTarget = new EventEmitter() as unknown as NodeJS.Process;
    const holderModule = pathToFileURL(
      path.join(import.meta.dirname, "..", "native-holder.ts"),
    ).href;
    const ignoreSignals = ignoreNativeHolderSignals as unknown as (
      target: NodeJS.Process,
      path: string,
      ownsSocket: () => boolean,
    ) => () => void;
    const removeFirstSignals = ignoreSignals(
      firstSignalTarget,
      socketPath,
      () => firstOwnsSocket,
    );
    let client: Client | null = null;
    try {
      client = await attach(socketPath);
      await expect.poll(() => firstPtyExit.current).toBeDefined();
      firstOwnsSocket = true;
      const firstLog = readFileSync(logPath, "utf8");

      const second = spawnProcess(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          "--input-type=module",
          "-e",
          `const { ignoreNativeHolderSignals, runNativeHolder } = await import(${JSON.stringify(holderModule)});
let ownsSocket = false;
ignoreNativeHolderSignals(process, ${JSON.stringify(socketPath)}, () => ownsSocket);
process.emit("SIGTERM");
const code = await runNativeHolder({
  socketPath: ${JSON.stringify(socketPath)},
  holderMarkerGeneration: ${String(firstMarker.generation)},
  holderMarkerToken: ${JSON.stringify(firstMarker.token)},
  cwd: ${JSON.stringify(os.tmpdir())},
  env: {},
  onSocketReady: () => { ownsSocket = true; },
  onSocketClosed: () => { ownsSocket = false; },
  prepare: async () => ({ command: "fake", args: [] }),
  spawnPty: () => { throw new Error("must not start a PTY"); },
});
process.stdout.write("exit:" + String(code) + ":" + String(ownsSocket) + "\\n");`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      let secondOutput = "";
      const secondExit = new Promise<void>((resolve, reject) => {
        second.stdout.on("data", (chunk: Buffer) => {
          secondOutput += chunk.toString("utf8");
        });
        second.once("error", reject);
        second.once("exit", (code, signal) => {
          if (code === 0 && signal === null) resolve();
          else reject(new Error(`competing holder exited: ${code} ${signal}`));
        });
      });
      await secondExit;
      expect(secondOutput.trim()).toBe("exit:1:false");

      expect(readFileSync(logPath, "utf8")).toBe(firstLog);
      firstPtyExit.current?.({ exitCode: 0 });
      await first;
      const finishedLog = readFileSync(logPath, "utf8");
      firstSignalTarget.emit("SIGTERM");
      expect(readFileSync(logPath, "utf8")).toBe(finishedLog);
    } finally {
      removeFirstSignals();
      client?.socket.destroy();
      firstPtyExit.current?.({ exitCode: 0 });
      await first;
    }
  });

  it("truncates oversized exception names before writing the record", () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");

    writeHolderTestEvent(socketPath, "uncaught-exception", {
      name: "E".repeat(1_024),
    });

    const [line] = readFileSync(logPath, "utf8").trim().split("\n");
    const record = JSON.parse(line ?? "{}") as Record<string, unknown>;
    expect(record.name).toBe("E".repeat(200));
    expect(statSync(logPath).size).toBeLessThanOrEqual(256 * 1024);
  });

  it("drops a serialized event that is larger than the log cap", () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    writeHolderTestEvent(
      socketPath,
      "oversized-record",
      oversizedHolderTestFields(),
    );

    expect(statSync(logPath).size).toBeLessThanOrEqual(256 * 1024);
    expect(readFileSync(logPath, "utf8")).toBe("");
  });

  it("sets an existing holder log to mode 0600 before appending", () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    writeFileSync(logPath, "existing\n", { mode: 0o644 });
    chmodSync(logPath, 0o644);

    writeHolderTestEvent(socketPath, "permission-check", { value: 1 });

    expect(statSync(logPath).mode & 0o777).toBe(0o600);
  });

  it("writes an adjacent log when the socket path has no suffix", () => {
    const socketPath = path.join(path.dirname(socketIn()), "holder");
    const logEvent = (
      nativeHolder as unknown as {
        logNativeHolderEvent?: (
          socketPath: string,
          event: string,
          fields: Record<string, number | string | null>,
        ) => void;
      }
    ).logNativeHolderEvent;

    expect(logEvent).toBeTypeOf("function");
    logEvent?.(socketPath, "probe", { value: 1 });

    const logPath = `${socketPath}.log`;
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(logPath)).toBe(true);
    const [line] = readFileSync(logPath, "utf8").trim().split("\n");
    expect(JSON.parse(line ?? "{}")).toMatchObject({
      event: "probe",
      value: 1,
    });
  });

  it("keeps the CLI running when its terminal goes away and reattaches to the same process", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP);
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];

    first.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 200));

    const second = await attach(socketPath);
    second.type("after restart\r");
    await second.waitFor(new RegExp(`got:after restart:${pid}`, "u"));
    expect(second.output).not.toMatch(/started:/u);

    second.type("\u0004");
    await expect(held).resolves.toBe(7);
    await expect.poll(() => second.exitCode).toBe(7);
    expect(existsSync(socketPath)).toBe(false);
  });

  it("serves the credential of the terminal that reattached and signals only a real change", async () => {
    const socketPath = socketIn();
    let current: () => string | null = () => null;
    let changes = 0;
    const marker = claimTestHolderMarker(socketPath);
    const held = runNativeHolder({
      socketPath,
      holderMarkerGeneration: marker.generation,
      holderMarkerToken: marker.token,
      cwd: os.tmpdir(),
      env: { ...process.env, PS1: "" },
      onCredentialChanged: () => {
        changes += 1;
      },
      prepare: async (context) => {
        current = context.currentCredential;
        return ECHO_LOOP;
      },
      spawnPty: (process, options) =>
        spawnPty(process.command, process.args, {
          name: "xterm-256color",
          cols: options.cols,
          rows: options.rows,
          cwd: options.cwd,
          env: options.env,
        }),
    });
    const sendCredential = (socket: net.Socket, value: string): void => {
      socket.write(
        encodeNativeHolderFrame(
          NativeHolderFrame.credential,
          Buffer.from(value),
        ),
      );
    };
    const socket = await waitForNativeHolder(socketPath, 30_000);
    if (socket === null) throw new Error("holder did not listen");
    sendCredential(socket, "credential-before-swap");
    const first = new Client(socket);
    await first.waitFor(/started:\d+/u);
    expect(current()).toBe("credential-before-swap");

    first.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const reattachedSocket = await waitForNativeHolder(socketPath, 30_000);
    if (reattachedSocket === null) throw new Error("holder did not listen");
    sendCredential(reattachedSocket, "credential-before-swap");
    sendCredential(reattachedSocket, "credential-after-swap");
    const second = new Client(reattachedSocket);
    await expect.poll(() => current()).toBe("credential-after-swap");
    expect(changes).toBe(2);

    second.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("logs each credential change and a repeated frame at most once per window, by fingerprint and never by value", async () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    const marker = claimTestHolderMarker(socketPath);
    const held = runNativeHolder({
      socketPath,
      holderMarkerGeneration: marker.generation,
      holderMarkerToken: marker.token,
      cwd: os.tmpdir(),
      env: { ...process.env, PS1: "" },
      prepare: async () => ECHO_LOOP,
      spawnPty: (process, options) =>
        spawnPty(process.command, process.args, {
          name: "xterm-256color",
          cols: options.cols,
          rows: options.rows,
          cwd: options.cwd,
          env: options.env,
        }),
    });
    const socket = await waitForNativeHolder(socketPath, 30_000);
    if (socket === null) throw new Error("holder did not listen");
    const send = (value: string): void => {
      socket.write(
        encodeNativeHolderFrame(
          NativeHolderFrame.credential,
          Buffer.from(value),
        ),
      );
    };
    const fingerprint = (value: string): string =>
      createHash("sha256").update(value).digest("hex").slice(0, 8);
    send("secret-credential-one");
    send("secret-credential-one");
    send("secret-credential-two");
    const client = new Client(socket);
    await client.waitFor(/started:\d+/u);
    const received = (): Array<Record<string, unknown>> =>
      readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === "credential-frame-received");
    await expect.poll(() => received().length).toBe(2);
    expect(received()).toEqual([
      expect.objectContaining({
        changed: 1,
        fingerprint: fingerprint("secret-credential-one"),
      }),
      expect.objectContaining({
        changed: 1,
        fingerprint: fingerprint("secret-credential-two"),
      }),
    ]);
    expect(readFileSync(logPath, "utf8")).not.toContain("secret-credential");

    client.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("stops the CLI when no terminal reattaches within the reap window", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP, 300);
    const client = await attach(socketPath);
    await client.waitFor(/started:/u);
    client.socket.destroy();
    const code = await held;
    expect(code).not.toBe(7);
    expect(existsSync(socketPath)).toBe(false);
  });

  it("stops the CLI as soon as bb reports its terminal closed for good, but never while a terminal is attached", async () => {
    const socketPath = socketIn();
    let checks = 0;
    const held = startHolder(socketPath, ECHO_LOOP, undefined, async () => {
      checks += 1;
      return "closed-for-good";
    });
    const client = await attach(socketPath);
    const pid = (await client.waitFor(/started:(\d+)/u))[1];
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(checks).toBe(0);
    client.type("still here\r");
    await client.waitFor(new RegExp(`got:still here:${pid}`, "u"));
    client.socket.destroy();
    const code = await held;
    expect(code).not.toBe(7);
    expect(checks).toBeGreaterThan(0);
  });

  it("keeps the CLI when bb cannot be reached or the terminal was lost with the daemon", async () => {
    const socketPath = socketIn();
    let checks = 0;
    const held = startHolder(socketPath, ECHO_LOOP, undefined, async () => {
      checks += 1;
      if (checks % 2 === 0) throw new Error("fetch failed");
      return "detached";
    });
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    first.socket.destroy();
    await expect.poll(() => checks).toBeGreaterThan(4);
    const second = await attach(socketPath);
    second.type("back\r");
    await second.waitFor(new RegExp(`got:back:${pid}`, "u"));
    second.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("never reaps the CLI while bb is unreachable, and reaps it once bb answers and nothing reattaches", async () => {
    const socketPath = socketIn();
    let reachable = false;
    const held = startHolder(socketPath, ECHO_LOOP, 300, async () => {
      if (!reachable) throw new Error("fetch failed");
      return "detached";
    });
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    first.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const second = await attach(socketPath);
    second.type("after outage\r");
    await second.waitFor(new RegExp(`got:after outage:${pid}`, "u"));
    reachable = true;
    second.socket.destroy();
    const code = await held;
    expect(code).not.toBe(7);
  });

  it("does not reap a detached CLI before any terminal check settles", async () => {
    const socketPath = socketIn();
    const pendingCheck = deferred<NativeTerminalCheck>();
    const checkStarted = deferred<void>();
    const ticksReached = deferred<void>();
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    let detached = false;
    let ticks = 0;
    const held = startHolderWithTick(
      socketPath,
      100,
      () => {
        checkStarted.resolve();
        return pendingCheck.promise;
      },
      async () => {
        if (detached && ++ticks >= 3) ticksReached.resolve();
      },
    );
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    detached = true;
    first.socket.destroy();
    await checkStarted.promise;
    now.mockReturnValue(1_000);
    await ticksReached.promise;

    const secondSocket = await waitForNativeHolder(socketPath, 500);
    expect(secondSocket).not.toBeNull();
    if (secondSocket === null) return;
    const second = new Client(secondSocket);
    second.type("pending check survived\r");
    await second.waitFor(new RegExp(`got:pending check survived:${pid}`, "u"));
    pendingCheck.resolve("detached");
    second.type("\u0004");
    await expect(held).resolves.toBe(7);
    now.mockRestore();
  });

  it("does not reap a detached CLI between awaiting-daemon results", async () => {
    const socketPath = socketIn();
    const firstCheck = deferred<NativeTerminalCheck>();
    const secondCheck = deferred<NativeTerminalCheck>();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const ticksReached = deferred<void>();
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    let detached = false;
    let checks = 0;
    let ticks = 0;
    const held = startHolderWithTick(
      socketPath,
      100,
      () => {
        checks += 1;
        if (checks === 1) {
          firstStarted.resolve();
          return firstCheck.promise;
        }
        secondStarted.resolve();
        return secondCheck.promise;
      },
      async () => {
        if (detached && ++ticks >= 3) ticksReached.resolve();
      },
    );
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    detached = true;
    first.socket.destroy();
    await firstStarted.promise;
    firstCheck.resolve("awaiting-daemon");
    await secondStarted.promise;
    now.mockReturnValue(1_000);
    await ticksReached.promise;

    const secondSocket = await waitForNativeHolder(socketPath, 500);
    expect(secondSocket).not.toBeNull();
    if (secondSocket === null) return;
    const second = new Client(secondSocket);
    second.type("awaiting check survived\r");
    await second.waitFor(new RegExp(`got:awaiting check survived:${pid}`, "u"));
    second.type("\u0004");
    await expect(held).resolves.toBe(7);
    now.mockRestore();
  });

  it("keeps a detached CLI alive while a terminal check never settles", async () => {
    const socketPath = socketIn();
    const checkStarted = deferred<void>();
    const ticksReached = deferred<void>();
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    let detached = false;
    let ticks = 0;
    const held = startHolderWithTick(
      socketPath,
      100,
      () => {
        checkStarted.resolve();
        return new Promise<NativeTerminalCheck>(() => undefined);
      },
      async () => {
        if (detached && ++ticks >= 3) ticksReached.resolve();
      },
    );
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    detached = true;
    first.socket.destroy();
    await checkStarted.promise;
    now.mockReturnValue(1_000);
    await ticksReached.promise;

    const secondSocket = await waitForNativeHolder(socketPath, 500);
    expect(secondSocket).not.toBeNull();
    if (secondSocket === null) return;
    const second = new Client(secondSocket);
    second.type("never settling check\r");
    await second.waitFor(new RegExp(`got:never settling check:${pid}`, "u"));
    second.type("\u0004");
    await expect(held).resolves.toBe(7);
    now.mockRestore();
  });

  it("does not reap when an awaiting-daemon result precedes a pending check past the reap age", async () => {
    const socketPath = socketIn();
    const firstCheck = deferred<NativeTerminalCheck>();
    const nextCheck = deferred<NativeTerminalCheck>();
    const firstStarted = deferred<void>();
    const nextStarted = deferred<void>();
    const ticksReached = deferred<void>();
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    let detached = false;
    let checks = 0;
    let ticks = 0;
    let completed = false;
    const held = startHolderWithTick(
      socketPath,
      100,
      () => {
        checks += 1;
        if (checks === 1) {
          firstStarted.resolve();
          return firstCheck.promise;
        }
        nextStarted.resolve();
        return nextCheck.promise;
      },
      async () => {
        if (detached && ++ticks >= 3) ticksReached.resolve();
      },
    ).then((code) => {
      completed = true;
      return code;
    });
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    detached = true;
    first.socket.destroy();
    await firstStarted.promise;
    firstCheck.resolve("awaiting-daemon");
    await nextStarted.promise;
    now.mockReturnValue(1_000);
    await ticksReached.promise;
    expect(completed).toBe(false);

    const secondSocket = await waitForNativeHolder(socketPath, 500);
    expect(secondSocket).not.toBeNull();
    if (secondSocket === null) return;
    const second = new Client(secondSocket);
    second.type("traced race survived\r");
    await second.waitFor(new RegExp(`got:traced race survived:${pid}`, "u"));
    second.type("\u0004");
    await expect(held).resolves.toBe(7);
    now.mockRestore();
  });

  it("reaps after a settled detached check when no client attaches", async () => {
    const socketPath = socketIn();
    const checkStarted = deferred<void>();
    const pendingCheck = deferred<NativeTerminalCheck>();
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const held = startHolder(socketPath, ECHO_LOOP, 100, () => {
      checkStarted.resolve();
      return pendingCheck.promise;
    });
    const first = await attach(socketPath);
    await first.waitFor(/started:/u);
    first.socket.destroy();
    await checkStarted.promise;
    pendingCheck.resolve("detached");
    await new Promise<void>((resolve) => setImmediate(resolve));
    now.mockReturnValue(100);
    await expect(held).resolves.not.toBe(7);
    now.mockRestore();
  });

  it("reaps one reap window after the last awaiting-daemon result", async () => {
    const socketPath = socketIn();
    const nextCheck = deferred<NativeTerminalCheck>();
    const nextStarted = deferred<void>();
    const ticksReached = deferred<void>();
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    let detached = false;
    let checks = 0;
    let ticks = 0;
    let completed = false;
    const held = startHolderWithTick(
      socketPath,
      100,
      () => {
        checks += 1;
        if (checks === 1) return Promise.resolve("awaiting-daemon");
        nextStarted.resolve();
        return nextCheck.promise;
      },
      async () => {
        if (detached && ++ticks >= 3) ticksReached.resolve();
      },
    ).then((code) => {
      completed = true;
      return code;
    });
    const first = await attach(socketPath);
    await first.waitFor(/started:/u);
    detached = true;
    first.socket.destroy();
    await nextStarted.promise;
    now.mockReturnValue(99);
    nextCheck.resolve("detached");
    await ticksReached.promise;
    expect(completed).toBe(false);
    now.mockReturnValue(100);
    await expect(held).resolves.not.toBe(7);
    now.mockRestore();
  });

  it("ignores EBADF resizes during redraw when the PTY fd closes before onExit", async () => {
    const socketPath = socketIn();
    let exit: ((event: { exitCode: number; signal?: number }) => void) | null =
      null;
    let exitEventDelivered = false;
    let resizeCalls = 0;
    let ptyFdClosed = false;
    const resizeRows: number[] = [];
    const marker = claimTestHolderMarker(socketPath);
    const held = runNativeHolder({
      socketPath,
      holderMarkerGeneration: marker.generation,
      holderMarkerToken: marker.token,
      cwd: os.tmpdir(),
      env: {},
      prepare: async () => ({ command: "fake", args: [] }),
      spawnPty: () => ({
        pid: 654,
        onData: () => undefined,
        onExit: (listener) => {
          exit = listener;
        },
        write: () => undefined,
        resize: (_cols, rows) => {
          resizeCalls += 1;
          resizeRows.push(rows);
          if (resizeCalls === 2) {
            exitEventDelivered = true;
            exit?.({ exitCode: 23 });
          }
          if (!ptyFdClosed) throw new Error("resize before fd close");
          throw new Error("ioctl(2) failed, EBADF");
        },
        kill: () => undefined,
      }),
    });
    const first = await attach(socketPath);
    await expect.poll(() => exit).not.toBeNull();
    first.socket.destroy();
    const second = await waitForNativeHolder(socketPath, 500);
    expect(second).not.toBeNull();
    if (second === null) return;
    ptyFdClosed = true;
    const resize = encodeNativeHolderFrame(
      NativeHolderFrame.resize,
      Buffer.from(JSON.stringify({ cols: 100, rows: 30 })),
    );
    second.write(Buffer.concat([resize, resize]));
    await expect(held).resolves.toBe(23);
    expect(exitEventDelivered).toBe(true);
    expect(resizeCalls).toBe(2);
    expect(resizeRows).toEqual([29, 30]);
  });

  it("keeps a detached CLI for twenty reap windows while bb waits for the host daemon, and reaps it once bb stops waiting", async () => {
    const socketPath = socketIn();
    let state: NativeTerminalCheck = "awaiting-daemon";
    let awaitingChecks = 0;
    let resolveAwaitingChecks!: () => void;
    const twentyAwaitingChecks = new Promise<void>((resolve) => {
      resolveAwaitingChecks = resolve;
    });
    const held = startHolder(socketPath, ECHO_LOOP, 100, async () => {
      awaitingChecks += 1;
      if (awaitingChecks >= 20) resolveAwaitingChecks();
      return state;
    });
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    first.socket.destroy();
    await twentyAwaitingChecks;
    const second = await attach(socketPath);
    second.type("daemon back\r");
    await second.waitFor(new RegExp(`got:daemon back:${pid}`, "u"));
    state = "detached";
    second.socket.destroy();
    expect(await held).not.toBe(7);
    const events = readFileSync(socketPath.replace(/\.sock$/u, ".log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; reason?: string });
    expect(
      events.filter((entry) => entry.event === "reap-paused"),
    ).toEqual([
      expect.objectContaining({ reason: "bb awaits the host daemon" }),
    ]);
    expect(events.at(-1)).toMatchObject({
      event: "holder-finish",
      reason: "reap after detach",
    });
  });

  it("gives up when no terminal ever attaches", async () => {
    const socketPath = socketIn();
    const marker = claimTestHolderMarker(socketPath);
    const code = await runNativeHolder({
      socketPath,
      holderMarkerGeneration: marker.generation,
      holderMarkerToken: marker.token,
      cwd: os.tmpdir(),
      env: process.env,
      firstClientTimeoutMs: 100,
      prepare: async () => ECHO_LOOP,
      spawnPty: () => {
        throw new Error("must not spawn without a terminal");
      },
    });
    expect(code).toBe(1);
    expect(existsSync(socketPath)).toBe(false);
  });

  it("shows why the CLI could not be prepared and exits", async () => {
    const socketPath = socketIn();
    const marker = claimTestHolderMarker(socketPath);
    const held = runNativeHolder({
      socketPath,
      holderMarkerGeneration: marker.generation,
      holderMarkerToken: marker.token,
      cwd: os.tmpdir(),
      env: process.env,
      prepare: async () => {
        throw new Error("thread is archived");
      },
      spawnPty: () => {
        throw new Error("must not spawn");
      },
    });
    const client = await attach(socketPath);
    await expect(held).resolves.toBe(1);
    await client.waitFor(/thread is archived/u);
  });

  it("pipes a terminal through the holder and returns the CLI's exit code", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, {
      command: "/bin/sh",
      args: ["-c", 'IFS= read -r line; echo "got:$line"; exit 3'],
    });
    const socket = await waitForNativeHolder(socketPath, 5_000);
    if (socket === null) throw new Error("holder did not listen");
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 90, rows: 30 });
    let shown = "";
    output.on("data", (chunk: Buffer) => {
      shown += chunk.toString("utf8");
    });
    const piped = pipeNativeHolderClient(socket, {
      input,
      output,
      fallbackSize: { cols: 120, rows: 40 },
    });
    input.write("hi\r");
    await expect(piped).resolves.toBe(3);
    await expect(held).resolves.toBe(3);
    expect(shown).toContain("got:hi");
  });

  it("checks holder liveness without replacing its terminal client", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, {
      command: process.execPath,
      args: [
        "-e",
        'process.stdin.setEncoding("utf8"); process.stdin.on("data", (data) => { process.stdout.write(`got:${data.trim()}:${process.pid}\\n`, () => process.exit(7)); }); process.stdout.write(`started:${process.pid}\\n`);',
      ],
    });
    const client = await attach(socketPath);
    const started = await client.waitFor(/started:(\d+)/u);

    await expect(nativeHolderIsAlive(socketPath)).resolves.toBe(true);
    client.type("AFTER\n");
    await client.waitFor(/got:AFTER:/u);
    await expect(held).resolves.toBe(7);
    expect(client.output).toContain(`started:${started[1]}`);
  });
});

describe("opening a native holder connection", () => {
  it("starts nothing when a reattach finds the CLI already ended while bb was away", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP);
    const client = await attach(socketPath);
    await client.waitFor(/started:/u);
    client.type("\u0004");
    await expect(held).resolves.toBe(7);
    client.socket.destroy();

    let starts = 0;
    const connection = await openNativeHolderConnection({
      socketPath,
      reattachOnly: true,
      startHolder: () => {
        starts += 1;
      },
      startTimeoutMs: 1_000,
    });
    expect(connection.kind).toBe("ended");
    expect(starts).toBe(0);
  });

  it("reattaches to a CLI that is still held", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP);
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    first.socket.destroy();

    const connection = await openNativeHolderConnection({
      socketPath,
      reattachOnly: true,
      startHolder: () => {
        throw new Error("must not start a second holder");
      },
      startTimeoutMs: 1_000,
    });
    if (connection.kind !== "attached") throw new Error(connection.kind);
    const second = new Client(connection.socket);
    second.type("again\r");
    await second.waitFor(new RegExp(`got:again:${pid}`, "u"));
    second.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("starts a holder for an ordinary open and reports one that never listens", async () => {
    const socketPath = socketIn();
    let held: Promise<number> | null = null;
    const connection = await openNativeHolderConnection({
      socketPath,
      reattachOnly: false,
      startHolder: () => {
        held = startHolder(socketPath, ECHO_LOOP);
      },
      startTimeoutMs: 5_000,
    });
    if (connection.kind !== "attached") throw new Error(connection.kind);
    const client = new Client(connection.socket);
    await client.waitFor(/started:/u);
    client.type("\u0004");
    await expect(held).resolves.toBe(7);

    const silent = await openNativeHolderConnection({
      socketPath: socketIn(),
      reattachOnly: false,
      startHolder: () => undefined,
      startTimeoutMs: 200,
    });
    expect(silent.kind).toBe("did-not-start");
  });
});

describe("connecting to a native holder between bind and listen", () => {
  const BIND_THEN_LISTEN = [
    "import os, socket, sys",
    "path = sys.argv[1]",
    "server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
    "server.bind(path)",
    "os.chmod(path, 0o600)",
    "sys.stdout.write('bound\\n'); sys.stdout.flush()",
    "if not sys.stdin.readline(): sys.exit(0)",
    "server.listen(8)",
    "sys.stdout.write('listening\\n'); sys.stdout.flush()",
    "sys.stdin.readline()",
  ].join("\n");

  interface BindOnlyChild {
    pid: number;
    listen(): Promise<void>;
    stop(): Promise<void>;
  }

  async function bindWithoutListening(
    socketPath: string,
  ): Promise<BindOnlyChild> {
    const child = spawnProcess("python3", ["-c", BIND_THEN_LISTEN, socketPath], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const events = readline.createInterface({ input: child.stdout });
    const waiters = new Map<string, () => void>();
    const seen = new Set<string>();
    events.on("line", (line) => {
      seen.add(line);
      waiters.get(line)?.();
    });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    const waitFor = (event: string): Promise<void> =>
      seen.has(event)
        ? Promise.resolve()
        : new Promise((resolve) => waiters.set(event, resolve));
    await waitFor("bound");
    return {
      pid: child.pid ?? 0,
      async listen() {
        child.stdin.write("go\n");
        await waitFor("listening");
      },
      async stop() {
        child.stdin.end();
        await exited;
      },
    };
  }

  it("keeps the socket of a live holder that has bound but not started listening, then attaches once it listens", async () => {
    const socketPath = socketIn();
    const child = await bindWithoutListening(socketPath);
    try {
      expect(child.pid).toBeGreaterThan(0);
      claimTestHolderMarker(socketPath, child.pid);
      expect(nativeHolderProcessIsAlive(socketPath)).toBe(true);
      const before = lstatSync(socketPath);

      expect(await nativeHolder.connectNativeHolder(socketPath)).toBeNull();

      const after = lstatSync(socketPath);
      expect({ dev: after.dev, ino: after.ino }).toEqual({
        dev: before.dev,
        ino: before.ino,
      });

      await child.listen();

      let starts = 0;
      let fallbacks = 0;
      const connection = await openNativeHolderConnection({
        socketPath,
        reattachOnly: false,
        startHolder: () => {
          starts += 1;
        },
        startFallbackHolder: () => {
          fallbacks += 1;
        },
        startTimeoutMs: 5_000,
      });
      if (connection.kind !== "attached") throw new Error(connection.kind);
      connection.socket.destroy();
      expect(starts).toBe(0);
      expect(fallbacks).toBe(0);
      const attached = lstatSync(socketPath);
      expect({ dev: attached.dev, ino: attached.ino }).toEqual({
        dev: before.dev,
        ino: before.ino,
      });
    } finally {
      await child.stop();
    }
  });

  it("removes a refused socket whose holder marker names a dead process", async () => {
    const socketPath = socketIn();
    const child = await bindWithoutListening(socketPath);
    try {
      await child.stop();
      expect(child.pid).toBeGreaterThan(0);
      claimTestHolderMarker(socketPath, child.pid);
      expect(nativeHolderProcessIsAlive(socketPath)).toBe(false);
      expect(existsSync(socketPath)).toBe(true);

      expect(await nativeHolder.connectNativeHolder(socketPath)).toBeNull();

      expect(existsSync(socketPath)).toBe(false);
    } finally {
      await child.stop();
    }
  });
});

describe("native holder app fallback window", () => {
  it("starts the fallback once when no socket appears inside the first window", async () => {
    const socketPath = socketIn();
    let held: Promise<number> | null = null;
    let fallbacks = 0;
    const connection = await openNativeHolderConnection({
      socketPath,
      reattachOnly: false,
      startHolder: () => undefined,
      startFallbackHolder: () => {
        fallbacks += 1;
        held = startHolder(socketPath, ECHO_LOOP);
      },
      fallbackWindowMs: 300,
      startTimeoutMs: 6_000,
    });
    if (connection.kind !== "attached") throw new Error(connection.kind);
    expect(fallbacks).toBe(1);
    const client = new Client(connection.socket);
    await client.waitFor(/started:/u);
    client.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("starts no fallback when the socket appears inside the first window", async () => {
    const socketPath = socketIn();
    let held: Promise<number> | null = null;
    let fallbacks = 0;
    const connection = await openNativeHolderConnection({
      socketPath,
      reattachOnly: false,
      startHolder: () => {
        held = startHolder(socketPath, ECHO_LOOP);
      },
      startFallbackHolder: () => {
        fallbacks += 1;
      },
      fallbackWindowMs: 5_000,
      startTimeoutMs: 6_000,
    });
    if (connection.kind !== "attached") throw new Error(connection.kind);
    expect(fallbacks).toBe(0);
    const client = new Client(connection.socket);
    await client.waitFor(/started:/u);
    client.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("starts no fallback when the holder is alive but slow to listen under load", async () => {
    const socketPath = socketIn();
    let held: Promise<number> | null = null;
    let fallbacks = 0;
    const progress: NativeHolderWaitProgress[] = [];
    let holderAlive = false;
    const connection = await openNativeHolderConnection({
      socketPath,
      reattachOnly: false,
      startHolder: () => {
        setTimeout(() => {
          holderAlive = true;
        }, 100);
        setTimeout(() => {
          held = startHolder(socketPath, ECHO_LOOP);
        }, 900);
      },
      startFallbackHolder: () => {
        fallbacks += 1;
      },
      holderHasStarted: () => holderAlive,
      onWaiting: (entry) => progress.push(entry),
      fallbackWindowMs: 300,
      startTimeoutMs: 6_000,
    });
    if (connection.kind !== "attached") throw new Error(connection.kind);
    expect(fallbacks).toBe(0);
    expect(progress[0]?.stage).toBe("launching");
    expect(progress.at(-1)?.stage).toBe("starting");
    expect(progress.at(-1)?.elapsedMs).toBeGreaterThan(300);
    const client = new Client(connection.socket);
    await client.waitFor(/started:/u);
    client.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("formats boot progress by stage", () => {
    expect(
      formatNativeHolderBootProgress({ elapsedMs: 4_200, stage: "launching" }),
    ).toBe("Launching the agent host... 4s");
    expect(
      formatNativeHolderBootProgress({ elapsedMs: 9_900, stage: "starting" }),
    ).toBe("Starting the agent... 9s");
  });

  it("launches one holder across two concurrent child-process launchers racing on the pid marker", async () => {
    const socketPath = socketIn();
    const dir = path.dirname(socketPath);
    const launchesPath = path.join(dir, "launches.txt");
    const fallbacksPath = path.join(dir, "fallbacks.txt");
    const ownersPath = path.join(dir, "owners.txt");
    const holderModule = pathToFileURL(
      path.join(import.meta.dirname, "..", "native-holder.ts"),
    ).href;
    const holderScript = [
      `import { appendFileSync } from "node:fs";`,
      `const { runNativeHolder, writeNativeHolderPidMarker } = await import(${JSON.stringify(holderModule)});`,
      `const markerGen = Number.parseInt(process.env.BB_HOLDER_GEN ?? "", 10);`,
      `const markerToken = process.env.BB_HOLDER_TOKEN ?? "";`,
      `const owned = writeNativeHolderPidMarker(${JSON.stringify(socketPath)}, process.pid, markerGen, markerToken);`,
      `if (owned === null) process.exit(1);`,
      `await new Promise((resolve) => setTimeout(resolve, 2_200));`,
      `let onData = () => undefined;`,
      `let onExit = () => undefined;`,
      `const code = await runNativeHolder({`,
      `  socketPath: ${JSON.stringify(socketPath)},`,
      `  holderMarkerGeneration: owned,`,
      `  holderMarkerToken: markerToken,`,
      `  cwd: ${JSON.stringify(os.tmpdir())},`,
      `  env: {},`,
      `  firstClientTimeoutMs: 10_000,`,
      `  reapAfterMs: 2_000,`,
      `  onSocketReady: () => appendFileSync(${JSON.stringify(ownersPath)}, String(process.pid) + "\\n"),`,
      `  prepare: async () => ({ command: "fake", args: [] }),`,
      `  spawnPty: () => {`,
      `    setTimeout(() => onData("owner:" + String(process.pid) + "\\r\\n"), 10);`,
      `    return {`,
      `      pid: process.pid,`,
      `      onData: (cb) => { onData = cb; },`,
      `      onExit: (cb) => { onExit = cb; },`,
      `      write: (input) => { if (input.includes("\\u0004")) onExit({ exitCode: 0 }); },`,
      `      resize: () => undefined,`,
      `      kill: () => onExit({ exitCode: 0 }),`,
      `    };`,
      `  },`,
      `});`,
      `process.exit(code);`,
    ].join("\n");
    const launcherScript = [
      `import { spawn } from "node:child_process";`,
      `import { appendFileSync } from "node:fs";`,
      `const { openNativeHolderConnection } = await import(${JSON.stringify(holderModule)});`,
      `const connection = await openNativeHolderConnection({`,
      `  socketPath: ${JSON.stringify(socketPath)},`,
      `  reattachOnly: false,`,
      `  startHolder: (generation, token) => {`,
      `    appendFileSync(${JSON.stringify(launchesPath)}, String(process.pid) + "\\n");`,
      `    spawn(`,
      `      process.execPath,`,
      `      ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", ${JSON.stringify(holderScript)}],`,
      `      { detached: true, stdio: "ignore", env: { ...process.env, BB_HOLDER_GEN: String(generation), BB_HOLDER_TOKEN: token } },`,
      `    ).unref();`,
      `  },`,
      `  startFallbackHolder: () => {`,
      `    appendFileSync(${JSON.stringify(fallbacksPath)}, String(process.pid) + "\\n");`,
      `  },`,
      `  fallbackWindowMs: 1_800,`,
      `  startTimeoutMs: 15_000,`,
      `});`,
      `if (connection.kind === "attached") connection.socket.destroy();`,
      `process.stdout.write(connection.kind + "\\n");`,
    ].join("\n");
    const runLauncher = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = spawnProcess(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            "--input-type=module",
            "-e",
            launcherScript,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (code === 0 && signal === null) resolve(stdout.trim());
          else reject(new Error(`launcher exited ${code} ${signal}: ${stderr}`));
        });
      });

    const [firstResult, secondResult] = await Promise.all([
      runLauncher(),
      runLauncher(),
    ]);
    expect(firstResult).toBe("attached");
    expect(secondResult).toBe("attached");
    const launches = readFileSync(launchesPath, "utf8").trim().split("\n");
    expect(launches).toHaveLength(1);
    expect(existsSync(fallbacksPath)).toBe(false);
    const owners = readFileSync(ownersPath, "utf8").trim().split("\n");
    expect(owners).toHaveLength(1);
    const client = await attach(socketPath);
    const match = await client.waitFor(/owner:(\d+)/u);
    expect(match[1]).toBe(owners[0]);
    client.type("\u0004");
    await expect.poll(() => existsSync(socketPath)).toBe(false);
    client.socket.destroy();
  });

  it(
    "claims and launches once across 25 multiprocess iterations when both racers pass a dead marker check before creating",
    async () => {
      const suiteDir = path.dirname(socketIn());
      const holderModule = pathToFileURL(
        path.join(import.meta.dirname, "..", "native-holder.ts"),
      ).href;
      const deadPid = await new Promise<number>((resolve, reject) => {
        const exitedChild = spawnProcess(
          process.execPath,
          ["-e", "process.exit(0)"],
          { stdio: "ignore" },
        );
        exitedChild.once("error", reject);
        exitedChild.once("exit", () => {
          if (exitedChild.pid === undefined) {
            reject(new Error("missing dead child pid"));
          } else {
            resolve(exitedChild.pid);
          }
        });
      });

      const holderWorkerScript = [
        `import readline from "node:readline";`,
        `const { runNativeHolder, writeNativeHolderPidMarker } = await import(${JSON.stringify(holderModule)});`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `rl.on("line", (line) => {`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.type !== "start") return;`,
        `  const generation = typeof msg.generation === "number" ? msg.generation : -1;`,
        `  const token = typeof msg.token === "string" ? msg.token : "";`,
        `  const owned = writeNativeHolderPidMarker(msg.socketPath, process.pid, generation, token);`,
        `  if (owned === null) {`,
        `    process.stdout.write(JSON.stringify({ type: "exited", iter: msg.iter, ok: false }) + "\\n");`,
        `    return;`,
        `  }`,
        `  let onData = () => undefined;`,
        `  let onExit = () => undefined;`,
        `  void runNativeHolder({`,
        `    socketPath: msg.socketPath,`,
        `    holderMarkerGeneration: owned,`,
        `    holderMarkerToken: token,`,
        `    cwd: ${JSON.stringify(os.tmpdir())},`,
        `    env: {},`,
        `    firstClientTimeoutMs: 20_000,`,
        `    reapAfterMs: 5_000,`,
        `    onSocketReady: () => {`,
        `      process.stdout.write(JSON.stringify({ type: "ready", iter: msg.iter, pid: process.pid }) + "\\n");`,
        `    },`,
        `    prepare: async () => ({ command: "fake", args: [] }),`,
        `    spawnPty: () => {`,
        `      setTimeout(() => onData("owner:" + String(process.pid) + "\\r\\n"), 5);`,
        `      return {`,
        `        pid: process.pid,`,
        `        onData: (cb) => { onData = cb; },`,
        `        onExit: (cb) => { onExit = cb; },`,
        `        write: (input) => { if (input.includes("\\u0004")) onExit({ exitCode: 0 }); },`,
        `        resize: () => undefined,`,
        `        kill: () => onExit({ exitCode: 0 }),`,
        `      };`,
        `    },`,
        `  }).then(`,
        `    () => process.stdout.write(JSON.stringify({ type: "exited", iter: msg.iter, ok: true }) + "\\n"),`,
        `    () => process.stdout.write(JSON.stringify({ type: "exited", iter: msg.iter, ok: false }) + "\\n"),`,
        `  );`,
        `});`,
        `process.stdout.write(JSON.stringify({ type: "booted" }) + "\\n");`,
      ].join("\n");

      const racerWorkerScript = (role: number): string =>
        [
          `import fs from "node:fs";`,
          `import path from "node:path";`,
          `import readline from "node:readline";`,
          `import { syncBuiltinESMExports } from "node:module";`,
          `const ROLE = ${String(role)};`,
          `const sleepBuf = new Int32Array(new SharedArrayBuffer(4));`,
          `const waitUntil = (predicate, timeoutMs = 15_000) => {`,
          `  const deadline = Date.now() + timeoutMs;`,
          `  while (!predicate()) {`,
          `    if (Date.now() >= deadline) throw new Error("barrier timeout");`,
          `    Atomics.wait(sleepBuf, 0, 0, 1);`,
          `  }`,
          `};`,
          `let state = null;`,
          `const origWriteFileSync = fs.writeFileSync;`,
          `const origRmSync = fs.rmSync;`,
          `const origUnlinkSync = fs.unlinkSync;`,
          `fs.rmSync = (targetPath, options) => {`,
          `  const active = state;`,
          `  const text = String(targetPath);`,
          `  if (active !== null && !active.settled && text.endsWith(".pid.lock") && !active.lockSynced) {`,
          `    active.lockSynced = true;`,
          `    origWriteFileSync(path.join(active.barrierDir, "ready-" + String(ROLE)), "1");`,
          `    waitUntil(() => fs.existsSync(path.join(active.barrierDir, "ready-0")) && fs.existsSync(path.join(active.barrierDir, "ready-1")));`,
          `    if (ROLE === 1) {`,
          `      waitUntil(() => fs.existsSync(path.join(active.barrierDir, "r0-cs")));`,
          `    }`,
          `  } else if (active !== null && !active.settled && active.lockSynced && ROLE === 0 && text.endsWith(".pid") && !fs.existsSync(path.join(active.barrierDir, "r0-cs"))) {`,
          `    origWriteFileSync(path.join(active.barrierDir, "r0-cs"), "1");`,
          `    waitUntil(() => fs.existsSync(path.join(active.barrierDir, "r1-claimed")));`,
          `  }`,
          `  return origRmSync(targetPath, options);`,
          `};`,
          `fs.unlinkSync = (targetPath) => {`,
          `  const active = state;`,
          `  if (active !== null && !active.settled) {`,
          `    active.claimedPaths.delete(String(targetPath));`,
          `  }`,
          `  return origUnlinkSync(targetPath);`,
          `};`,
          `fs.writeFileSync = (filePath, data, options) => {`,
          `  const active = state;`,
          `  const text = String(filePath);`,
          `  const isExclusive = typeof options === "object" && options !== null && "flag" in options && options.flag === "wx";`,
          `  const isLaunchClaim = isExclusive && typeof data === "string" && data.startsWith("launch:");`,
          `  const isGenClaim = isLaunchClaim && text.includes(".pid.") && !text.endsWith(".pid.lock");`,
          `  if (active !== null && !active.settled && isGenClaim && !active.launchSynced) {`,
          `    active.launchSynced = true;`,
          `    origWriteFileSync(path.join(active.barrierDir, "ready-" + String(ROLE)), "1");`,
          `    waitUntil(() => fs.existsSync(path.join(active.barrierDir, "ready-0")) && fs.existsSync(path.join(active.barrierDir, "ready-1")));`,
          `  }`,
          `  const result = origWriteFileSync(filePath, data, options);`,
          `  if (active !== null && !active.settled && isLaunchClaim) {`,
          `    active.claimedPaths.add(text);`,
          `    if (active.lockSynced && ROLE === 1) {`,
          `      origWriteFileSync(path.join(active.barrierDir, "r1-claimed"), "1");`,
          `    }`,
          `  }`,
          `  return result;`,
          `};`,
          `syncBuiltinESMExports();`,
          `const { openNativeHolderConnection } = await import(${JSON.stringify(holderModule)});`,
          `const rl = readline.createInterface({ input: process.stdin });`,
          `rl.on("line", async (line) => {`,
          `  const msg = JSON.parse(line);`,
          `  if (msg.type !== "race") return;`,
          `  const current = {`,
          `    barrierDir: msg.barrierDir,`,
          `    claimedPaths: new Set(),`,
          `    launchSynced: false,`,
          `    lockSynced: false,`,
          `    settled: false,`,
          `  };`,
          `  origWriteFileSync(path.join(msg.barrierDir, "enter-" + String(ROLE)), "1");`,
          `  waitUntil(() => fs.existsSync(path.join(msg.barrierDir, "enter-0")) && fs.existsSync(path.join(msg.barrierDir, "enter-1")));`,
          `  state = current;`,
          `  let fallbacks = 0;`,
          `  try {`,
          `    const connection = await openNativeHolderConnection({`,
          `      socketPath: msg.socketPath,`,
          `      reattachOnly: false,`,
          `      startHolder: (generation, token) => {`,
          `        current.settled = true;`,
          `        process.stdout.write(JSON.stringify({`,
          `          type: "start-holder",`,
          `          iter: msg.iter,`,
          `          socketPath: msg.socketPath,`,
          `          generation,`,
          `          token,`,
          `        }) + "\\n");`,
          `      },`,
          `      startFallbackHolder: (generation, token) => {`,
          `        fallbacks += 1;`,
          `        process.stdout.write(JSON.stringify({`,
          `          type: "start-holder",`,
          `          iter: msg.iter,`,
          `          socketPath: msg.socketPath,`,
          `          generation,`,
          `          token,`,
          `        }) + "\\n");`,
          `      },`,
          `      onWaiting: () => {`,
          `        current.settled = true;`,
          `      },`,
          `      fallbackWindowMs: 8_000,`,
          `      startTimeoutMs: 25_000,`,
          `    });`,
          `    current.settled = true;`,
          `    if (connection.kind === "attached") connection.socket.destroy();`,
          `    process.stdout.write(JSON.stringify({`,
          `      type: "result",`,
          `      iter: msg.iter,`,
          `      kind: connection.kind,`,
          `      claims: current.claimedPaths.size,`,
          `      fallbacks,`,
          `    }) + "\\n");`,
          `  } catch (error) {`,
          `    process.stdout.write(JSON.stringify({`,
          `      type: "error",`,
          `      iter: msg.iter,`,
          `      message: error instanceof Error ? error.message : String(error),`,
          `    }) + "\\n");`,
          `  }`,
          `});`,
          `process.stdout.write(JSON.stringify({ type: "booted" }) + "\\n");`,
        ].join("\n");

      interface IterTracking {
        exited: number;
        exitWaiters: (() => void)[];
        launches: { generation: number | null }[];
        owners: number[];
        ownerWaiters: (() => void)[];
      }

      const iterations = new Map<number, IterTracking>();
      const getIter = (iter: number): IterTracking => {
        let entry = iterations.get(iter);
        if (entry === undefined) {
          entry = {
            exited: 0,
            exitWaiters: [],
            launches: [],
            owners: [],
            ownerWaiters: [],
          };
          iterations.set(iter, entry);
        }
        return entry;
      };

      const children: ReturnType<typeof spawnProcess>[] = [];
      const spawnJsonWorker = (
        script: string,
        onMessage: (msg: Record<string, unknown>) => void,
      ): Promise<ReturnType<typeof spawnProcess>> =>
        new Promise((resolve, reject) => {
          const child = spawnProcess(
            process.execPath,
            [
              "--experimental-strip-types",
              "--no-warnings",
              "--input-type=module",
              "-e",
              script,
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          children.push(child);
          let stderr = "";
          let booted = false;
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          if (child.stdout === null) {
            reject(new Error("worker missing stdout"));
            return;
          }
          const rl = readline.createInterface({ input: child.stdout });
          rl.on("line", (line) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.type === "booted" && !booted) {
              booted = true;
              resolve(child);
              return;
            }
            onMessage(msg);
          });
          child.once("error", reject);
          child.once("exit", (code, signal) => {
            if (!booted) {
              reject(
                new Error(`worker exited before boot ${code} ${signal}: ${stderr}`),
              );
            }
          });
        });

      interface RacerResult {
        claims: number;
        fallbacks: number;
        kind: string;
      }

      const racerWaiters = [
        new Map<
          number,
          { resolve: (res: RacerResult) => void; reject: (err: Error) => void }
        >(),
        new Map<
          number,
          { resolve: (res: RacerResult) => void; reject: (err: Error) => void }
        >(),
      ] as const;

      try {
        const holderWorkers = await Promise.all([
          spawnJsonWorker(holderWorkerScript, (msg) => {
            const iter = Number(msg.iter);
            const entry = getIter(iter);
            if (msg.type === "ready") {
              entry.owners.push(Number(msg.pid));
              for (const notify of entry.ownerWaiters.splice(0)) notify();
            } else if (msg.type === "exited") {
              entry.exited += 1;
              for (const notify of entry.exitWaiters.splice(0)) notify();
            }
          }),
          spawnJsonWorker(holderWorkerScript, (msg) => {
            const iter = Number(msg.iter);
            const entry = getIter(iter);
            if (msg.type === "ready") {
              entry.owners.push(Number(msg.pid));
              for (const notify of entry.ownerWaiters.splice(0)) notify();
            } else if (msg.type === "exited") {
              entry.exited += 1;
              for (const notify of entry.exitWaiters.splice(0)) notify();
            }
          }),
        ]);

        const handleRacerMessage =
          (role: 0 | 1) =>
          (msg: Record<string, unknown>): void => {
            const iter = Number(msg.iter);
            if (msg.type === "start-holder") {
              const entry = getIter(iter);
              const generation =
                typeof msg.generation === "number" ? msg.generation : null;
              entry.launches.push({ generation });
              const worker =
                holderWorkers[(entry.launches.length - 1) % holderWorkers.length];
              worker?.stdin?.write(
                `${JSON.stringify({
                  type: "start",
                  iter,
                  socketPath: msg.socketPath,
                  generation,
                  token: typeof msg.token === "string" ? msg.token : null,
                })}\n`,
              );
              return;
            }
            const waiter = racerWaiters[role].get(iter);
            if (waiter === undefined) return;
            racerWaiters[role].delete(iter);
            if (msg.type === "error") {
              waiter.reject(new Error(String(msg.message)));
              return;
            }
            waiter.resolve({
              claims: Number(msg.claims),
              fallbacks: Number(msg.fallbacks),
              kind: String(msg.kind),
            });
          };

        const racers = await Promise.all([
          spawnJsonWorker(racerWorkerScript(0), handleRacerMessage(0)),
          spawnJsonWorker(racerWorkerScript(1), handleRacerMessage(1)),
        ]);

        for (let iter = 0; iter < 25; iter += 1) {
          const iterDir = path.join(suiteDir, `i${String(iter)}`);
          const barrierDir = path.join(iterDir, "b");
          mkdirSync(barrierDir, { recursive: true, mode: 0o700 });
          const socketPath = path.join(iterDir, "t.sock");
          const markerPrefix = socketPath.replace(/\.sock$/u, ".pid");
          writeFileSync(markerPrefix, `${String(deadPid)}\n`, { mode: 0o600 });
          writeFileSync(`${markerPrefix}.lock`, `${String(deadPid)}\n`, {
            mode: 0o600,
          });
          writeFileSync(`${markerPrefix}.1`, `${String(deadPid)}\n`, {
            mode: 0o600,
          });

          const runRacer = (role: 0 | 1): Promise<RacerResult> =>
            new Promise((resolve, reject) => {
              racerWaiters[role].set(iter, { resolve, reject });
              racers[role]?.stdin?.write(
                `${JSON.stringify({
                  type: "race",
                  iter,
                  socketPath,
                  barrierDir,
                })}\n`,
              );
            });

          const [first, second] = await Promise.all([
            runRacer(0),
            runRacer(1),
          ]);
          expect(readdirSync(barrierDir)).toEqual(
            expect.arrayContaining(["ready-0", "ready-1"]),
          );
          expect(first.kind).toBe("attached");
          expect(second.kind).toBe("attached");
          expect(first.claims + second.claims).toBe(1);
          expect(first.fallbacks + second.fallbacks).toBe(0);
          const entry = getIter(iter);
          expect(entry.launches).toEqual([{ generation: 2 }]);
          await new Promise<void>((resolve, reject) => {
            if (entry.owners.length >= 1) {
              resolve();
              return;
            }
            const timer = setTimeout(
              () => reject(new Error("timed out waiting for holder ready")),
              5_000,
            );
            entry.ownerWaiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
          expect(entry.owners).toHaveLength(1);
          expect(existsSync(`${markerPrefix}.1`)).toBe(false);
          expect(existsSync(`${markerPrefix}.2`)).toBe(true);

          const client = await attach(socketPath);
          const match = await client.waitFor(/owner:(\d+)/u);
          expect(Number(match[1])).toBe(entry.owners[0]);
          client.type("\u0004");
          await new Promise<void>((resolve) => {
            if (entry.exited >= entry.launches.length) {
              resolve();
              return;
            }
            entry.exitWaiters.push(resolve);
          });
          client.socket.destroy();
          expect(existsSync(socketPath)).toBe(false);
        }
      } finally {
        for (const child of children) {
          child.kill("SIGKILL");
        }
      }
    },
    60_000,
  );

  it(
    "keeps socket ownership and pid marker aligned across 20 multiprocess iterations of same-generation app and fallback races",
    async () => {
      const shortTmp = existsSync("/tmp") ? "/tmp" : os.tmpdir();
      const suiteDir = mkdtempSync(path.join(shortTmp, "bb-r3-"));
      tempDirs.push(suiteDir);
      const holderModule = pathToFileURL(
        path.join(import.meta.dirname, "..", "native-holder.ts"),
      ).href;

      const sameGenWorkerScript = (role: 0 | 1): string =>
        [
          `import fs from "node:fs";`,
          `import path from "node:path";`,
          `import readline from "node:readline";`,
          `const ROLE = ${String(role)};`,
          `const NL = String.fromCharCode(10);`,
          `const CRLF = String.fromCharCode(13, 10);`,
          `const EOT = String.fromCharCode(4);`,
          `const sleepBuf = new Int32Array(new SharedArrayBuffer(4));`,
          `const waitUntil = (predicate, timeoutMs = 5_000) => {`,
          `  const deadline = Date.now() + timeoutMs;`,
          `  while (!predicate()) {`,
          `    if (Date.now() >= deadline) throw new Error("barrier timeout");`,
          `    Atomics.wait(sleepBuf, 0, 0, 1);`,
          `  }`,
          `};`,
          `const writeFlag = (barrierDir, name) => {`,
          `  if (!barrierDir) return;`,
          `  const target = path.join(barrierDir, name);`,
          `  if (!fs.existsSync(target)) fs.writeFileSync(target, "1");`,
          `};`,
          `const { runNativeHolder, writeNativeHolderPidMarker } = await import(${JSON.stringify(holderModule)});`,
          `const stops = new Map();`,
          `const rl = readline.createInterface({ input: process.stdin });`,
          `rl.on("line", (line) => {`,
          `  const msg = JSON.parse(line);`,
          `  if (msg.type === "stop") {`,
          `    const stop = stops.get(msg.caseId);`,
          `    if (stop !== undefined) stop();`,
          `    return;`,
          `  }`,
          `  if (msg.type !== "run") return;`,
          `  if (msg.mode === "app-first" && ROLE === 1) {`,
          `    waitUntil(() => fs.existsSync(path.join(msg.barrierDir, "r0-ready")));`,
          `  }`,
          `  if (msg.mode === "fallback-first" && ROLE === 0) {`,
          `    waitUntil(() => fs.existsSync(path.join(msg.barrierDir, "r1-ready")));`,
          `  }`,
          `  if (msg.mode === "crossed" && ROLE === 1) {`,
          `    waitUntil(() => fs.existsSync(path.join(msg.barrierDir, "r0-marked")));`,
          `  }`,
          `  const owned = writeNativeHolderPidMarker(msg.socketPath, process.pid, msg.generation, msg.token);`,
          `  if (msg.mode === "crossed" && ROLE === 0) {`,
          `    writeFlag(msg.barrierDir, "r0-marked");`,
          `    waitUntil(() => fs.existsSync(path.join(msg.barrierDir, "r1-settled")));`,
          `  }`,
          `  let onData = () => undefined;`,
          `  let onExit = () => undefined;`,
          `  let stopped = false;`,
          `  const triggerExit = () => {`,
          `    if (stopped) return;`,
          `    stopped = true;`,
          `    onExit({ exitCode: 0 });`,
          `  };`,
          `  stops.set(msg.caseId, triggerExit);`,
          `  let bound = false;`,
          `  void runNativeHolder({`,
          `    socketPath: msg.socketPath,`,
          `    holderMarkerGeneration: owned,`,
          `    holderMarkerToken: msg.token,`,
          `    cwd: ${JSON.stringify(os.tmpdir())},`,
          `    env: {},`,
          `    firstClientTimeoutMs: 8_000,`,
          `    reapAfterMs: 5_000,`,
          `    onSocketReady: () => {`,
          `      bound = true;`,
          `      if (msg.mode === "app-first" && ROLE === 0) writeFlag(msg.barrierDir, "r0-ready");`,
          `      if (msg.mode === "fallback-first" && ROLE === 1) writeFlag(msg.barrierDir, "r1-ready");`,
          `      if (msg.mode === "crossed" && ROLE === 1) writeFlag(msg.barrierDir, "r1-settled");`,
          `      process.stdout.write(JSON.stringify({ type: "bound", caseId: msg.caseId, role: ROLE, pid: process.pid, owned }) + NL);`,
          `    },`,
          `    prepare: async () => ({ command: "fake", args: [] }),`,
          `    spawnPty: () => {`,
          `      if (stopped) setImmediate(() => onExit({ exitCode: 0 }));`,
          `      else setImmediate(() => onData("owner:" + String(process.pid) + CRLF));`,
          `      return {`,
          `        pid: process.pid,`,
          `        onData: (cb) => { onData = cb; },`,
          `        onExit: (cb) => { onExit = cb; if (stopped) setImmediate(() => cb({ exitCode: 0 })); },`,
          `        write: (input) => { if (input.includes(EOT)) triggerExit(); },`,
          `        resize: () => undefined,`,
          `        kill: () => triggerExit(),`,
          `      };`,
          `    },`,
          `  }).then(`,
          `    (code) => {`,
          `      stops.delete(msg.caseId);`,
          `      if (msg.mode === "app-first" && ROLE === 0) writeFlag(msg.barrierDir, "r0-ready");`,
          `      if (msg.mode === "fallback-first" && ROLE === 1) writeFlag(msg.barrierDir, "r1-ready");`,
          `      if (msg.mode === "crossed" && ROLE === 1) writeFlag(msg.barrierDir, "r1-settled");`,
          `      process.stdout.write(JSON.stringify({ type: "done", caseId: msg.caseId, role: ROLE, pid: process.pid, owned, bound, ok: true, code }) + NL);`,
          `    },`,
          `    (error) => {`,
          `      stops.delete(msg.caseId);`,
          `      if (msg.mode === "app-first" && ROLE === 0) writeFlag(msg.barrierDir, "r0-ready");`,
          `      if (msg.mode === "fallback-first" && ROLE === 1) writeFlag(msg.barrierDir, "r1-ready");`,
          `      if (msg.mode === "crossed" && ROLE === 1) writeFlag(msg.barrierDir, "r1-settled");`,
          `      process.stdout.write(JSON.stringify({ type: "done", caseId: msg.caseId, role: ROLE, pid: process.pid, owned, bound, ok: false, code: 1, error: error instanceof Error ? error.message : String(error) }) + NL);`,
          `    },`,
          `  );`,
          `});`,
          `process.stdout.write(JSON.stringify({ type: "booted", pid: process.pid }) + NL);`,
        ].join("\n");

      interface HolderDoneEvent {
        bound: boolean;
        code: number;
        error?: string;
        ok: boolean;
        owned: number | null;
        pid: number;
        role: number;
      }

      interface CaseState {
        boundEvents: { owned: number | null; pid: number; role: number }[];
        boundWaiters: (() => void)[];
        doneEvents: Map<number, HolderDoneEvent>;
        doneWaiters: (() => void)[];
      }

      const cases = new Map<string, CaseState>();
      const getCase = (caseId: string): CaseState => {
        let state = cases.get(caseId);
        if (state === undefined) {
          state = {
            boundEvents: [],
            boundWaiters: [],
            doneEvents: new Map(),
            doneWaiters: [],
          };
          cases.set(caseId, state);
        }
        return state;
      };

      const children: ReturnType<typeof spawnProcess>[] = [];
      const spawnHolderWorker = (
        role: 0 | 1,
      ): Promise<{ child: ReturnType<typeof spawnProcess>; pid: number }> =>
        new Promise((resolve, reject) => {
          const child = spawnProcess(
            process.execPath,
            [
              "--experimental-strip-types",
              "--no-warnings",
              "--input-type=module",
              "-e",
              sameGenWorkerScript(role),
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          children.push(child);
          let stderr = "";
          let booted = false;
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          if (child.stdout === null) {
            reject(new Error("worker missing stdout"));
            return;
          }
          const rl = readline.createInterface({ input: child.stdout });
          rl.on("line", (line) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.type === "booted" && !booted) {
              booted = true;
              resolve({ child, pid: Number(msg.pid) });
              return;
            }
            const caseId = String(msg.caseId ?? "");
            const entry = getCase(caseId);
            if (msg.type === "bound") {
              entry.boundEvents.push({
                role: Number(msg.role),
                pid: Number(msg.pid),
                owned: typeof msg.owned === "number" ? msg.owned : null,
              });
              for (const notify of entry.boundWaiters.splice(0)) notify();
            } else if (msg.type === "done") {
              entry.doneEvents.set(Number(msg.role), {
                role: Number(msg.role),
                pid: Number(msg.pid),
                owned: typeof msg.owned === "number" ? msg.owned : null,
                bound: Boolean(msg.bound),
                ok: Boolean(msg.ok),
                code: Number(msg.code),
                ...(typeof msg.error === "string" ? { error: msg.error } : {}),
              });
              for (const notify of entry.doneWaiters.splice(0)) notify();
            }
          });
          child.once("error", reject);
          child.once("exit", (code, signal) => {
            if (!booted) {
              reject(
                new Error(
                  `holder worker exited before boot ${code} ${signal}: ${stderr}`,
                ),
              );
            }
          });
        });

      const waitForCaseCondition = (
        label: string,
        entry: CaseState,
        predicate: () => boolean,
        timeoutMs = 5_000,
      ): Promise<void> =>
        new Promise((resolve, reject) => {
          if (predicate()) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            reject(new Error(`timed out at ${label}: bound=${JSON.stringify(entry.boundEvents)} done=${JSON.stringify([...entry.doneEvents.entries()])}`));
          }, timeoutMs);
          const check = (): void => {
            if (predicate()) {
              clearTimeout(timer);
              resolve();
              return;
            }
            entry.boundWaiters.push(check);
            entry.doneWaiters.push(check);
          };
          entry.boundWaiters.push(check);
          entry.doneWaiters.push(check);
        });

      try {
        const [worker0, worker1] = await Promise.all([
          spawnHolderWorker(0),
          spawnHolderWorker(1),
        ]);
        expect(worker0.pid).not.toBe(worker1.pid);

        const assertSingleLiveOwnerAndCleanup = async (
          caseId: string,
          socketPath: string,
          expectedPid: number,
          expectedGeneration: number,
          activeRoles: number[],
        ): Promise<void> => {
          const entry = getCase(caseId);
          await waitForCaseCondition(
            caseId + ":bound",
            entry,
            () => entry.boundEvents.length >= 1,
          );
          expect(entry.boundEvents).toHaveLength(1);
          expect(entry.boundEvents[0]).toEqual({
            role: expectedPid === worker0.pid ? 0 : 1,
            pid: expectedPid,
            owned: expectedGeneration,
          });
          expect(() => process.kill(expectedPid, 0)).not.toThrow();
          expect(nativeHolderProcessIsAlive(socketPath)).toBe(true);
          const markerPath = nativeHolderPidMarkerPath(socketPath);
          expect(existsSync(markerPath)).toBe(true);
          expect(readFileSync(markerPath, "utf8").trim()).toBe(
            String(expectedPid),
          );
          const thirdClaim = claimNativeHolderLaunch(socketPath);
          expect(thirdClaim.claimed).toBe(false);

          let extraLaunches = 0;
          let extraFallbacks = 0;
          const connection = await openNativeHolderConnection({
            socketPath,
            reattachOnly: false,
            startHolder: () => {
              extraLaunches += 1;
            },
            startFallbackHolder: () => {
              extraFallbacks += 1;
            },
            fallbackWindowMs: 200,
            startTimeoutMs: 3_000,
          });
          expect(extraLaunches).toBe(0);
          expect(extraFallbacks).toBe(0);
          if (connection.kind !== "attached") throw new Error(connection.kind);
          const client = new Client(connection.socket);
          client.socket.write(
            encodeNativeHolderFrame(
              NativeHolderFrame.resize,
              Buffer.from(JSON.stringify({ cols: 80, rows: 24 })),
            ),
          );
          const match = await client.waitFor(/owner:(\d+)/u);
          expect(Number(match[1])).toBe(expectedPid);
          client.type("\u0004");
          worker0.child.stdin?.write(
            `${JSON.stringify({ type: "stop", caseId })}\n`,
          );
          worker1.child.stdin?.write(
            `${JSON.stringify({ type: "stop", caseId })}\n`,
          );
          await waitForCaseCondition(caseId + ":cleanup", entry, () =>
            activeRoles.every((r) => entry.doneEvents.has(r)),
          );
          client.socket.destroy();
          expect(existsSync(socketPath)).toBe(false);
          expect(nativeHolderProcessIsAlive(socketPath)).toBe(false);
        };

        const readClaimToken = (
          socketPath: string,
          generation: number,
          claimToken: string | null | undefined,
        ): string => {
          if (typeof claimToken === "string" && claimToken.length > 0) {
            return claimToken;
          }
          const raw = readFileSync(
            `${socketPath.replace(/\.sock$/u, ".pid")}.${String(generation)}`,
            "utf8",
          ).trim();
          return raw.split(":")[2] ?? "";
        };

        for (let iter = 0; iter < 20; iter += 1) {
          const iterDir = path.join(suiteDir, `r3-${String(iter)}`);
          mkdirSync(iterDir, { recursive: true, mode: 0o700 });

          for (const scenario of [
            {
              mode: "app-first",
              expectedWinnerRole: 0 as const,
              expectedFlag: "r0-ready",
            },
            {
              mode: "fallback-first",
              expectedWinnerRole: 1 as const,
              expectedFlag: "r1-ready",
            },
            {
              mode: "crossed",
              expectedWinnerRole: 0 as const,
              expectedFlag: "r0-marked",
            },
          ]) {
            const caseId = `${String(iter)}-${scenario.mode}`;
            const caseDir = path.join(iterDir, scenario.mode);
            const barrierDir = path.join(caseDir, "b");
            mkdirSync(barrierDir, { recursive: true, mode: 0o700 });
            const socketPath = path.join(caseDir, "t.sock");
            const claim = claimNativeHolderLaunch(socketPath);
            expect(claim.claimed).toBe(true);
            const generation = claim.generation ?? 1;
            const token = readClaimToken(socketPath, generation, claim.token);

            if (scenario.mode === "app-first") {
              const wrongTokenId = `${caseId}-wrong-token`;
              const wrongEntry = getCase(wrongTokenId);
              worker1.child.stdin?.write(
                `${JSON.stringify({
                  type: "run",
                  caseId: wrongTokenId,
                  mode: "single",
                  socketPath,
                  generation,
                  token: "deadbeefdeadbeef",
                  barrierDir: "",
                })}\n`,
              );
              await waitForCaseCondition(
                wrongTokenId,
                wrongEntry,
                () => wrongEntry.doneEvents.has(1),
              );
              expect(wrongEntry.boundEvents).toHaveLength(0);
              expect(wrongEntry.doneEvents.get(1)?.owned).toBeNull();
              expect(wrongEntry.doneEvents.get(1)?.code).toBe(1);
            }

            const entry = getCase(caseId);
            const payload = JSON.stringify({
              type: "run",
              caseId,
              mode: scenario.mode,
              socketPath,
              generation,
              token,
              barrierDir,
            });
            worker0.child.stdin?.write(`${payload}\n`);
            worker1.child.stdin?.write(`${payload}\n`);

            const loserRole = scenario.expectedWinnerRole === 0 ? 1 : 0;
            const winnerPid =
              scenario.expectedWinnerRole === 0 ? worker0.pid : worker1.pid;
            await waitForCaseCondition(
              caseId + ":settle",
              entry,
              () =>
                (entry.boundEvents.length >= 1 &&
                  entry.doneEvents.has(loserRole)) ||
                (entry.doneEvents.has(0) && entry.doneEvents.has(1)),
            );
            expect(existsSync(path.join(barrierDir, scenario.expectedFlag))).toBe(
              true,
            );
            if (scenario.mode === "crossed") {
              expect(existsSync(path.join(barrierDir, "r1-settled"))).toBe(
                true,
              );
            }
            const loserDone = entry.doneEvents.get(loserRole);
            expect(loserDone?.bound).toBe(false);
            expect(loserDone?.owned).toBeNull();
            expect(loserDone?.code).toBe(1);

            await assertSingleLiveOwnerAndCleanup(
              caseId,
              socketPath,
              winnerPid,
              generation,
              [0, 1],
            );
            claim.release();
          }

          const failCaseDir = path.join(iterDir, "bind-loss");
          const failBarrierDir = path.join(failCaseDir, "b");
          mkdirSync(failBarrierDir, { recursive: true, mode: 0o700 });
          const failSocketPath = path.join(failCaseDir, "t.sock");
          const blocker = net.createServer();
          await new Promise<void>((resolve, reject) => {
            blocker.once("error", reject);
            blocker.listen(failSocketPath, () => resolve());
          });
          try {
            const firstClaim = claimNativeHolderLaunch(failSocketPath);
            expect(firstClaim.claimed).toBe(true);
            const gen1 = firstClaim.generation ?? 1;
            const tok1 = readClaimToken(
              failSocketPath,
              gen1,
              firstClaim.token,
            );
            const failCaseId = `${String(iter)}-bind-loss-g1`;
            const failEntry = getCase(failCaseId);
            const failPayload = JSON.stringify({
              type: "run",
              caseId: failCaseId,
              mode: "app-first",
              socketPath: failSocketPath,
              generation: gen1,
              token: tok1,
              barrierDir: failBarrierDir,
            });
            worker0.child.stdin?.write(`${failPayload}\n`);
            worker1.child.stdin?.write(`${failPayload}\n`);
            await waitForCaseCondition(
              failCaseId + ":fail",
              failEntry,
              () =>
                failEntry.doneEvents.has(0) && failEntry.doneEvents.has(1),
            );
            expect(failEntry.boundEvents).toHaveLength(0);
            expect(failEntry.doneEvents.get(0)?.owned).toBe(gen1);
            expect(failEntry.doneEvents.get(0)?.ok).toBe(false);
            expect(failEntry.doneEvents.get(1)?.owned).toBeNull();
            expect(failEntry.doneEvents.get(1)?.bound).toBe(false);
            expect(nativeHolderProcessIsAlive(failSocketPath)).toBe(false);
            firstClaim.release();
          } finally {
            await new Promise<void>((resolve) => blocker.close(() => resolve()));
            rmSync(failSocketPath, { force: true });
          }

          const recoverCaseId = `${String(iter)}-bind-loss-g2`;
          let recoveryLaunches = 0;
          const recovered = await openNativeHolderConnection({
            socketPath: failSocketPath,
            reattachOnly: false,
            startHolder: (gen2, tok2) => {
              recoveryLaunches += 1;
              const token2 = readClaimToken(failSocketPath, gen2, tok2);
              worker1.child.stdin?.write(
                `${JSON.stringify({
                  type: "run",
                  caseId: recoverCaseId,
                  mode: "single",
                  socketPath: failSocketPath,
                  generation: gen2,
                  token: token2,
                  barrierDir: "",
                })}\n`,
              );
            },
            startTimeoutMs: 5_000,
          });
          expect(recoveryLaunches).toBe(1);
          if (recovered.kind !== "attached") throw new Error(recovered.kind);
          recovered.socket.destroy();

          await assertSingleLiveOwnerAndCleanup(
            recoverCaseId,
            failSocketPath,
            worker1.pid,
            2,
            [1],
          );
        }
      } finally {
        for (const child of children) {
          child.kill("SIGKILL");
        }
      }
    },
    60_000,
  );

  it("reports did-not-start after the fallback also never listens", async () => {
    let fallbacks = 0;
    const connection = await openNativeHolderConnection({
      socketPath: socketIn(),
      reattachOnly: false,
      startHolder: () => undefined,
      startFallbackHolder: () => {
        fallbacks += 1;
      },
      fallbackWindowMs: 100,
      startTimeoutMs: 400,
    });
    expect(connection.kind).toBe("did-not-start");
    expect(fallbacks).toBe(1);
  });

  it("does not let a late second holder replace a live socket", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP);
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    await expect(startHolder(socketPath, ECHO_LOOP)).rejects.toThrow();
    first.socket.destroy();
    const connection = await openNativeHolderConnection({
      socketPath,
      reattachOnly: true,
      startHolder: () => {
        throw new Error("must not start a second holder");
      },
      startTimeoutMs: 1_000,
    });
    if (connection.kind !== "attached") throw new Error(connection.kind);
    const again = new Client(connection.socket);
    again.type("still\r");
    await again.waitFor(new RegExp(`got:still:${pid}`, "u"));
    again.type("\u0004");
    await expect(held).resolves.toBe(7);
  });

  it("never binds the socket and leaves marker, socket, and log files unchanged when runNativeHolder or writeNativeHolderPidMarker lacks an owned marker for this pid", async () => {
    const snapshotDir = (
      dir: string,
    ): { entries: string[]; contents: Record<string, string> } => {
      const entries = readdirSync(dir).sort();
      const contents: Record<string, string> = {};
      for (const entry of entries) {
        const full = path.join(dir, entry);
        const stat = lstatSync(full);
        contents[entry] = stat.isSocket()
          ? "<socket>"
          : stat.isDirectory()
            ? "<dir>"
            : readFileSync(full, "utf8");
      }
      return { entries, contents };
    };

    const callUntypedWriteMarker = writeNativeHolderPidMarker as unknown as (
      ...args: unknown[]
    ) => number | null;
    const callUntypedRunHolder = runNativeHolder as unknown as (
      options: Record<string, unknown>,
    ) => Promise<number>;

    const baseHolderOptions = (
      targetSocketPath: string,
      counters: { ready: number; prepared: number; spawned: number },
    ): Record<string, unknown> => ({
      socketPath: targetSocketPath,
      cwd: os.tmpdir(),
      env: {},
      onSocketReady: () => {
        counters.ready += 1;
      },
      prepare: async () => {
        counters.prepared += 1;
        return { command: "fake", args: [] };
      },
      spawnPty: () => {
        counters.spawned += 1;
        throw new Error("must not spawn PTY");
      },
    });

    const emptySocket = socketIn();
    const emptyDir = path.dirname(emptySocket);
    const beforeEmpty = snapshotDir(emptyDir);
    expect(beforeEmpty).toEqual({ entries: [], contents: {} });

    expect(callUntypedWriteMarker(emptySocket)).toBeNull();
    expect(callUntypedWriteMarker(emptySocket, process.pid)).toBeNull();
    expect(callUntypedWriteMarker(emptySocket, process.pid, 1)).toBeNull();
    expect(
      writeNativeHolderPidMarker(emptySocket, process.pid, 1, "0123456789abcdef"),
    ).toBeNull();
    expect(snapshotDir(emptyDir)).toEqual(beforeEmpty);

    const emptyCounters = { ready: 0, prepared: 0, spawned: 0 };
    for (const extra of [
      {},
      { holderMarkerGeneration: undefined, holderMarkerToken: undefined },
      { holderMarkerGeneration: null, holderMarkerToken: "0123456789abcdef" },
      { holderMarkerGeneration: 0, holderMarkerToken: "0123456789abcdef" },
      { holderMarkerGeneration: -1, holderMarkerToken: "0123456789abcdef" },
      {
        holderMarkerGeneration: Number.MAX_SAFE_INTEGER + 1,
        holderMarkerToken: "0123456789abcdef",
      },
      { holderMarkerGeneration: 1 },
      { holderMarkerToken: "0123456789abcdef" },
      { holderMarkerGeneration: 1, holderMarkerToken: "" },
      { holderMarkerGeneration: 1, holderMarkerToken: "not-hex!" },
      { holderMarkerGeneration: 1, holderMarkerToken: "0123456789abcdef" },
    ]) {
      await expect(
        callUntypedRunHolder({
          ...baseHolderOptions(emptySocket, emptyCounters),
          ...extra,
        }),
      ).resolves.toBe(1);
      expect(snapshotDir(emptyDir)).toEqual(beforeEmpty);
    }
    expect(emptyCounters).toEqual({ ready: 0, prepared: 0, spawned: 0 });
    expect(await waitForNativeHolder(emptySocket, 80)).toBeNull();

    const launchOnlySocket = socketIn();
    const launchOnlyDir = path.dirname(launchOnlySocket);
    const launchClaim = claimNativeHolderLaunch(launchOnlySocket);
    expect(launchClaim.claimed).toBe(true);
    const beforeLaunchOnly = snapshotDir(launchOnlyDir);
    const launchCounters = { ready: 0, prepared: 0, spawned: 0 };
    await expect(
      runNativeHolder({
        socketPath: launchOnlySocket,
        holderMarkerGeneration: launchClaim.generation ?? 1,
        holderMarkerToken: launchClaim.token ?? "",
        cwd: os.tmpdir(),
        env: {},
        onSocketReady: () => {
          launchCounters.ready += 1;
        },
        prepare: async () => {
          launchCounters.prepared += 1;
          return { command: "fake", args: [] };
        },
        spawnPty: () => {
          launchCounters.spawned += 1;
          throw new Error("must not spawn PTY");
        },
      }),
    ).resolves.toBe(1);
    expect(launchCounters).toEqual({ ready: 0, prepared: 0, spawned: 0 });
    expect(snapshotDir(launchOnlyDir)).toEqual(beforeLaunchOnly);
    launchClaim.release();

    const otherPidSocket = socketIn();
    const otherPidDir = path.dirname(otherPidSocket);
    const otherClaim = claimNativeHolderLaunch(otherPidSocket);
    expect(otherClaim.claimed).toBe(true);
    const otherGen = otherClaim.generation ?? 1;
    const otherToken = otherClaim.token ?? "";
    expect(
      writeNativeHolderPidMarker(
        otherPidSocket,
        process.ppid,
        otherGen,
        otherToken,
      ),
    ).toBe(otherGen);
    writeFileSync(
      otherPidSocket.replace(/\.sock$/u, ".log"),
      "owner-log-line\n",
      { mode: 0o600 },
    );
    const otherServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      otherServer.once("error", reject);
      otherServer.listen(otherPidSocket, () => resolve());
    });
    try {
      const beforeOther = snapshotDir(otherPidDir);
      const otherCounters = { ready: 0, prepared: 0, spawned: 0 };
      for (const extra of [
        {},
        { holderMarkerGeneration: otherGen },
        { holderMarkerGeneration: otherGen, holderMarkerToken: "" },
        {
          holderMarkerGeneration: otherGen,
          holderMarkerToken: "deadbeefdeadbeef",
        },
        { holderMarkerGeneration: otherGen, holderMarkerToken: otherToken },
      ]) {
        await expect(
          callUntypedRunHolder({
            ...baseHolderOptions(otherPidSocket, otherCounters),
            ...extra,
          }),
        ).resolves.toBe(1);
        expect(snapshotDir(otherPidDir)).toEqual(beforeOther);
      }
      expect(callUntypedWriteMarker(otherPidSocket, process.pid)).toBeNull();
      expect(snapshotDir(otherPidDir)).toEqual(beforeOther);
      expect(otherCounters).toEqual({ ready: 0, prepared: 0, spawned: 0 });
    } finally {
      otherClaim.release();
      await new Promise<void>((resolve) => otherServer.close(() => resolve()));
    }

    const otherUnboundSocket = socketIn();
    const otherUnboundDir = path.dirname(otherUnboundSocket);
    const unboundClaim = claimNativeHolderLaunch(otherUnboundSocket);
    expect(unboundClaim.claimed).toBe(true);
    const unboundGen = unboundClaim.generation ?? 1;
    const unboundToken = unboundClaim.token ?? "";
    expect(
      writeNativeHolderPidMarker(
        otherUnboundSocket,
        process.ppid,
        unboundGen,
        unboundToken,
      ),
    ).toBe(unboundGen);
    writeFileSync(
      otherUnboundSocket.replace(/\.sock$/u, ".log"),
      "keep-log\n",
      { mode: 0o600 },
    );
    const beforeUnbound = snapshotDir(otherUnboundDir);
    const unboundCounters = { ready: 0, prepared: 0, spawned: 0 };
    await expect(
      runNativeHolder({
        socketPath: otherUnboundSocket,
        holderMarkerGeneration: unboundGen,
        holderMarkerToken: unboundToken,
        cwd: os.tmpdir(),
        env: {},
        onSocketReady: () => {
          unboundCounters.ready += 1;
        },
        prepare: async () => {
          unboundCounters.prepared += 1;
          return { command: "fake", args: [] };
        },
        spawnPty: () => {
          unboundCounters.spawned += 1;
          throw new Error("must not spawn PTY");
        },
      }),
    ).resolves.toBe(1);
    expect(unboundCounters).toEqual({ ready: 0, prepared: 0, spawned: 0 });
    expect(existsSync(otherUnboundSocket)).toBe(false);
    expect(snapshotDir(otherUnboundDir)).toEqual(beforeUnbound);
    unboundClaim.release();
  });
});

describe("native holder signals", () => {
  it.skipIf(!bashSupportsPs0)(
    "keeps bash OSC command and cwd reports through the holder PTY",
    async () => {
    const socketPath = socketIn();
    const rcFile = path.join(path.dirname(socketPath), "bashrc");
    writeFileSync(
      rcFile,
      `PS1=''\nPS0=$'\\e]133;B\\a\\e]133;C\\a'\nPROMPT_COMMAND='printf "\\e]133;D;0\\a\\e]133;A\\a\\e]7;file://localhost%s\\a" "$PWD"'\n`,
    );
    const held = startHolder(socketPath, {
      command: "/bin/bash",
      args: ["--rcfile", rcFile, "-i"],
    });
    const client = await attach(socketPath);
    try {
      await client.waitFor(/\x1b\]133;A\x07/u);
      client.type("cd /tmp\r");
      await client.waitFor(/\x1b\]7;file:\/\/localhost\/tmp\x07/u);
      expect(client.output).toContain("\x1b]133;B\x07\x1b]133;C\x07");
      expect(client.output).toContain("\x1b]133;D;0\x07\x1b]133;A\x07");
    } finally {
      client.type("exit\r");
      await held;
    }
  },
  );

  it("survives the termination signals a bb quit or a process manager sends, so its CLI keeps running", async () => {
    const holderModule = pathToFileURL(
      path.join(import.meta.dirname, "..", "native-holder.ts"),
    ).href;
    const child = spawnProcess(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        "--input-type=module",
        "-e",
        `const { ignoreNativeHolderSignals } = await import(${JSON.stringify(holderModule)});
ignoreNativeHolderSignals(process);
process.stdout.write("ready\\n");
setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("ready")) resolve();
        });
        child.once("exit", (code, signal) =>
          reject(new Error(`holder exited early: ${code} ${signal}`)),
        );
      });
      for (const signal of [
        "SIGTERM",
        "SIGHUP",
        "SIGINT",
        "SIGQUIT",
      ] as const) {
        child.kill(signal);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect({
          signal,
          exitCode: child.exitCode,
          signalCode: child.signalCode,
        }).toEqual({
          signal,
          exitCode: null,
          signalCode: null,
        });
      }
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("records ignored signals and fake PTY lifecycle events without terminal data", async () => {
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    const signalTarget = new EventEmitter() as unknown as NodeJS.Process;
    const ignoreSignals = ignoreNativeHolderSignals as unknown as (
      target: NodeJS.Process,
      socketPath: string,
    ) => () => void;
    const removeSignals = ignoreSignals(signalTarget, socketPath);
    signalTarget.emit("SIGTERM");
    const ptyExit: {
      current: ((event: { exitCode: number; signal?: number }) => void) | null;
    } = { current: null };
    const marker = claimTestHolderMarker(socketPath, 321);
    const held = runNativeHolder({
      socketPath,
      holderMarkerGeneration: marker.generation,
      holderMarkerToken: marker.token,
      holderPid: 321,
      holderPgid: 321,
      holderSid: 321,
      cwd: os.tmpdir(),
      env: {},
      prepare: async () => ({ command: "fake", args: [] }),
      spawnPty: () => ({
        pid: 654,
        onData: () => undefined,
        onExit: (listener) => {
          ptyExit.current = listener;
        },
        write: () => undefined,
        resize: () => undefined,
        kill: () => undefined,
      }),
    });
    try {
      const client = await attach(socketPath);
      await expect.poll(() => ptyExit.current).not.toBeNull();
      ptyExit.current?.({ exitCode: 9 });
      await expect(held).resolves.toBe(9);
      const lines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.map(({ event }) => event)).toEqual([
        "ignored-signal",
        "holder-start",
        "pty-child-exit",
        "holder-finish",
      ]);
      expect(lines[0]).toMatchObject({ signal: "SIGTERM" });
      expect(lines[1]).toMatchObject({
        pid: 321,
        pgid: 321,
        sid: 321,
        cliPid: 654,
      });
      expect(lines[2]).toMatchObject({ exitCode: 9, signal: null });
      expect(lines[3]).toMatchObject({ reason: "child exited" });
      for (const line of lines) {
        expect(line.time).toMatch(/^\d{4}-\d\d-\d\dT/u);
      }
      expect(readFileSync(logPath, "utf8")).not.toContain("terminal content");
      client.socket.destroy();
    } finally {
      removeSignals();
    }
  });
});

describe("native terminal closed for good", () => {
  const exited = (closeReason: string | null) => ({
    terminal: { status: "exited", closeReason },
  });

  it.each([
    ["the thread is gone", null, true],
    ["no terminal is recorded", { terminal: null }, false],
    [
      "the terminal is running",
      { terminal: { status: "running", closeReason: null } },
      false,
    ],
    [
      "the daemon connection dropped",
      { terminal: { status: "disconnected", closeReason: null } },
      false,
    ],
    ["the daemon went away", exited("daemon-disconnect"), false],
    ["the terminal process exited", exited("process-exit"), false],
    ["the terminal never opened", exited("open-timeout"), false],
    ["the user closed the terminal", exited("user"), true],
    ["the thread was archived", exited("thread-archived"), true],
    ["the thread was deleted", exited("thread-deleted"), true],
    ["the workspace was destroyed", exited("environment-destroyed"), true],
    ["the machine was removed", exited("host-removed"), true],
  ] as const)("when %s", (_name, view, closed) => {
    expect(nativeTerminalClosedForGood(view)).toBe(closed);
  });

  it.each([
    ["the thread is gone", null, "closed-for-good"],
    ["the user closed the terminal", exited("user"), "closed-for-good"],
    ["the machine was removed", exited("host-removed"), "closed-for-good"],
    [
      "bb lost the host daemon and waits for it",
      { terminal: { status: "disconnected", closeReason: null } },
      "awaiting-daemon",
    ],
    [
      "the terminal is running",
      { terminal: { status: "running", closeReason: null } },
      "detached",
    ],
    ["bb gave up on the daemon", exited("daemon-disconnect"), "detached"],
    ["no terminal is recorded", { terminal: null }, "detached"],
  ] as const)("checks the terminal as %s", (_name, view, state) => {
    expect(nativeTerminalCheck(view)).toBe(state);
  });
});

describe("checking whether bb closed a native terminal for good", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
    );
  });

  async function bb(
    handler: (response: http.ServerResponse) => void,
  ): Promise<string> {
    const server = http.createServer((_request, response) => handler(response));
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("server has no port");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  const answering = (status: number, body: string) =>
    bb((response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body);
    });
  const stallingAfterHeaders = () =>
    bb((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{");
    });
  const hungBeforeHeaders = () => bb(() => undefined);

  async function closedPort(): Promise<string> {
    const url = await answering(200, "{}");
    const server = servers.pop();
    await new Promise((resolve) => server?.close(resolve));
    return url;
  }

  const check = (
    baseUrl: string,
    timeoutMs = 5_000,
    fetch?: typeof globalThis.fetch,
  ) =>
    checkNativeTerminal({
      baseUrl,
      threadId: "thr_x",
      timeoutMs,
      fetch,
    });

  it("treats a missing thread as closed for good", async () => {
    await expect(
      check(
        await answering(404, '{"error":{"code":"not_found","message":"x"}}'),
      ),
    ).resolves.toBe("closed-for-good");
  });

  it("counts a server error as bb answering and the terminal not closed", async () => {
    await expect(
      check(
        await answering(500, '{"error":{"code":"internal","message":"x"}}'),
      ),
    ).resolves.toBe("detached");
  });

  it("counts a response the CLI could not read as bb answering", async () => {
    await expect(check(await answering(200, "not json"))).resolves.toBe(
      "detached",
    );
  });

  it("counts a response whose body stalls past the timeout as bb answering", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
            if (signal?.aborted) {
              controller.error(signal.reason);
              return;
            }
            signal?.addEventListener(
              "abort",
              () => controller.error(signal.reason),
              { once: true },
            );
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    await expect(check("http://127.0.0.1", 50, fetch)).resolves.toBe("detached");
  });

  it.each([
    ["the connection is refused", closedPort],
    ["bb accepts the connection but never sends headers", hungBeforeHeaders],
  ] as const)("reports bb unreachable when %s", async (name, start) => {
    const timeoutMs = name.includes("never sends headers") ? 50 : 5_000;
    await expect(check(await start(), timeoutMs)).rejects.toBeInstanceOf(
      NativeBbUnreachableError,
    );
  });

  it("keeps a detached CLI while bb never sends headers, and reaps it once bb answers", async () => {
    let hung = true;
    const baseUrl = await bb((response) => {
      if (hung) return;
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"terminal":{"status":"running","closeReason":null}}');
    });
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP, 300, () =>
      check(baseUrl, 100),
    );
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    first.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const second = await attach(socketPath);
    second.type("still held\r");
    await second.waitFor(new RegExp(`got:still held:${pid}`, "u"));
    hung = false;
    second.socket.destroy();
    expect(await held).not.toBe(7);
  });

  it("reaps an abandoned detached CLI once bb stays unreachable past unreachableReapAfterMs", async () => {
    const deadUrl = await closedPort();
    const socketPath = socketIn();
    const logPath = socketPath.replace(/\.sock$/u, ".log");
    const marker = claimTestHolderMarker(socketPath);
    const detachedAt = Date.now();
    const held = runNativeHolder({
      socketPath,
      holderMarkerGeneration: marker.generation,
      holderMarkerToken: marker.token,
      cwd: os.tmpdir(),
      env: { ...process.env, PS1: "" },
      reapAfterMs: 50,
      unreachableReapAfterMs: 300,
      detachedCheckIntervalMs: 25,
      checkTerminal: () => check(deadUrl, 50),
      prepare: async () => ECHO_LOOP,
      spawnPty: (process, options) =>
        spawnPty(process.command, process.args, {
          name: "xterm-256color",
          cols: options.cols,
          rows: options.rows,
          cwd: options.cwd,
          env: options.env,
        }),
    });
    const client = await attach(socketPath);
    await client.waitFor(/started:(\d+)/u);
    client.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 120));
    await expect(nativeHolderIsAlive(socketPath)).resolves.toBe(true);
    expect(await held).not.toBe(7);
    expect(Date.now() - detachedAt).toBeGreaterThanOrEqual(250);
    await expect(nativeHolderIsAlive(socketPath)).resolves.toBe(false);
    const events = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "holder-finish",
        reason: "reap after unreachable",
      }),
    );
  });

  it.each([
    [
      "reap after unreachable",
      () => Promise.reject(new NativeBbUnreachableError("no answer")),
    ],
    ["explicit close", () => Promise.resolve("closed-for-good" as const)],
  ] as const)(
    "still reports %s when the CLI takes longer than the reap window to exit",
    async (reason, firstCheck) => {
      let checks = 0;
      const socketPath = socketIn();
      const marker = claimTestHolderMarker(socketPath);
      const held = runNativeHolder({
        socketPath,
        holderMarkerGeneration: marker.generation,
        holderMarkerToken: marker.token,
        cwd: os.tmpdir(),
        env: { ...process.env, PS1: "" },
        reapAfterMs: 50,
        unreachableReapAfterMs: 0,
        detachedCheckIntervalMs: 25,
        checkTerminal: () => {
          checks += 1;
          return checks === 1 ? firstCheck() : new Promise(() => undefined);
        },
        prepare: async () => ({
          command: "/bin/sh",
          args: [
            "-c",
            'trap "trap : HUP; sleep 0.4; exit 3" HUP; echo "started:$$"; while :; do sleep 0.05; done',
          ],
        }),
        spawnPty: (process, options) =>
          spawnPty(process.command, process.args, {
            name: "xterm-256color",
            cols: options.cols,
            rows: options.rows,
            cwd: options.cwd,
            env: options.env,
          }),
      });
      const client = await attach(socketPath);
      await client.waitFor(/started:\d+/u);
      client.socket.destroy();
      await expect(held).resolves.toBe(3);
      const events = readFileSync(
        socketPath.replace(/\.sock$/u, ".log"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.at(-1)).toMatchObject({ event: "holder-finish", reason });
    },
  );

  it("keeps the same shell PID and replays output across a daemon restart", async () => {
    const socketPath = socketIn();
    const command: NativeHolderProcess = {
      command: "/bin/sh",
      args: [
        "-c",
        'printf "BEFORE:%s\\n" "$$"; (sleep 0.2; printf "GAP:%s\\n" "$$") & while IFS= read -r line; do eval "$line"; done; wait',
      ],
    };
    const held = startHolder(socketPath, command);
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/BEFORE:(\d+)/u))[1];
    first.socket.destroy();
    await expect(nativeHolderIsAlive(socketPath)).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 400));

    const second = await attach(socketPath);
    await second.waitFor(new RegExp(`GAP:${pid}`, "u"));
    second.type("echo AFTER:$$\r");
    await second.waitFor(new RegExp(`AFTER:${pid}`, "u"));

    const output = first.output + second.output;
    expect(output.match(new RegExp(`BEFORE:${pid}`, "gu"))).toHaveLength(1);
    expect(output.match(new RegExp(`GAP:${pid}`, "gu"))).toHaveLength(1);
    expect(output.match(new RegExp(`AFTER:${pid}`, "gu"))).toHaveLength(1);

    second.type("\u0004");
    await held;
    second.socket.destroy();
  });

  it("does not resurrect a shell after the terminal closes while detached", async () => {
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP, 300, async () => "closed-for-good");
    const first = await attach(socketPath);
    await first.waitFor(/started:(\d+)/u);
    first.socket.destroy();

    await expect(held).resolves.not.toBe(7);
    expect(await waitForNativeHolder(socketPath, 100)).toBeNull();
  });

  it("reaps an orphaned shell when a stock server marks its terminal disconnected", async () => {
    let terminal: { status: string; closeReason: string | null } = {
      status: "disconnected",
      closeReason: null,
    };
    const socketPath = socketIn();
    const held = startHolder(
      socketPath,
      ECHO_LOOP,
      200,
      async () => nativeTerminalCheck({ terminal }),
    );
    const first = await attach(socketPath);
    await first.waitFor(/started:(\d+)/u);
    first.socket.destroy();
    terminal = { status: "exited", closeReason: "daemon-disconnect" };

    await expect(held).resolves.not.toBe(7);
    expect(await waitForNativeHolder(socketPath, 100)).toBeNull();
  });

  it("keeps a detached CLI past the reap window while bb answers that its terminal awaits the host daemon", async () => {
    let waiting = true;
    let awaitingChecks = 0;
    let resolveAwaitingChecks!: () => void;
    const twentyAwaitingChecks = new Promise<void>((resolve) => {
      resolveAwaitingChecks = resolve;
    });
    const baseUrl = await bb((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          terminal: {
            status: waiting ? "disconnected" : "running",
            closeReason: null,
          },
        }),
      );
    });
    const socketPath = socketIn();
    const held = startHolder(socketPath, ECHO_LOOP, 300, async () => {
      const state = await check(baseUrl);
      if (state === "awaiting-daemon") {
        awaitingChecks += 1;
        if (awaitingChecks >= 20) resolveAwaitingChecks();
      }
      return state;
    });
    const first = await attach(socketPath);
    const pid = (await first.waitFor(/started:(\d+)/u))[1];
    first.socket.destroy();
    await twentyAwaitingChecks;
    const second = await attach(socketPath);
    second.type("survived\r");
    await second.waitFor(new RegExp(`got:survived:${pid}`, "u"));
    waiting = false;
    second.socket.destroy();
    expect(await held).not.toBe(7);
  });

  it.each(["thread-archived", "host-removed"] as const)(
    "ends a CLI that waits for the host daemon at once when bb closes its terminal for good as %s",
    async (closeReason) => {
      let closed = false;
      const baseUrl = await bb((response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            terminal: closed
              ? { status: "exited", closeReason }
              : { status: "disconnected", closeReason: null },
          }),
        );
      });
      const socketPath = socketIn();
      const held = startHolder(socketPath, ECHO_LOOP, 60_000, () =>
        check(baseUrl),
      );
      const client = await attach(socketPath);
      await client.waitFor(/started:/u);
      client.socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 300));
      closed = true;
      const startedWaiting = Date.now();
      expect(await held).not.toBe(7);
      expect(Date.now() - startedWaiting).toBeLessThan(5_000);
      const events = readFileSync(
        socketPath.replace(/\.sock$/u, ".log"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; reason?: string });
      expect(events.at(-1)).toMatchObject({
        event: "holder-finish",
        reason: "explicit close",
      });
    },
  );

  it.each([
    ["answering with unreadable responses", () => answering(200, "not json")],
    ["stalling after headers", stallingAfterHeaders],
  ] as const)(
    "still reaps a detached CLI while bb keeps %s",
    async (_name, start) => {
      const baseUrl = await start();
      const socketPath = socketIn();
      const held = startHolder(socketPath, ECHO_LOOP, 300, () =>
        check(baseUrl),
      );
      const client = await attach(socketPath);
      await client.waitFor(/started:/u);
      client.socket.destroy();
      expect(await held).not.toBe(7);
    },
  );
});

describe("native holder attach marker", () => {
  it("writes one marker each time a holder client attaches", () => {
    const output = { write: vi.fn() };

    writeNativeHolderAttachMarker(output, "term-1");
    writeNativeHolderAttachMarker(output, "term-1");

    expect(output.write.mock.calls).toEqual([
      ["\u001b]7717;bb-holder;term-1\u0007"],
      ["\u001b]7717;bb-holder;term-1\u0007"],
    ]);
  });
});

describe("native holder frames", () => {
  it("decodes frames split across chunks and several frames in one chunk", () => {
    const one = encodeNativeHolderFrame(
      NativeHolderFrame.output,
      Buffer.from("héllo"),
    );
    const two = encodeNativeHolderFrame(
      NativeHolderFrame.exit,
      Buffer.from('{"code":0}'),
    );
    const joined = Buffer.concat([one, two]);
    const decoder = new NativeHolderFrameDecoder();
    expect(decoder.push(joined.subarray(0, 3))).toEqual([]);
    const messages = decoder.push(joined.subarray(3));
    expect(messages.map((message) => message.type)).toEqual([
      NativeHolderFrame.output,
      NativeHolderFrame.exit,
    ]);
    expect(messages[0]?.payload.toString("utf8")).toBe("héllo");
  });
});

describe("native holder socket path", () => {
  it("scopes the socket to the bb server so a dev server never attaches to another server's CLI", () => {
    const base = { home: "/Users/a", threadId: "thr_abc", tmpDir: "/tmp" };
    const live = nativeHolderSocketPath({
      ...base,
      baseUrl: "http://127.0.0.1:38886",
    });
    const dev = nativeHolderSocketPath({
      ...base,
      baseUrl: "http://127.0.0.1:38999",
    });
    expect(live).not.toBe(dev);
    expect(live.startsWith("/Users/a/.bb/native-terminals/thr_abc-")).toBe(
      true,
    );
  });

  describe("behind a host daemon proxy", () => {
    const SERVER_URL = "https://bb.example.test";
    const PROXY_URL = "http://127.0.0.1:40555";

    function resolver(env: NodeJS.ProcessEnv) {
      const shortTmp = existsSync("/tmp") ? "/tmp" : os.tmpdir();
      const home = mkdtempSync(path.join(shortTmp, "bb-scope-"));
      tempDirs.push(home);
      const args = { home, threadId: "thr_abc", tmpDir: home };
      return {
        named: (baseUrl: string) => {
          const socketPath = nativeHolderSocketPath({ ...args, baseUrl });
          mkdirSync(path.dirname(socketPath), { recursive: true });
          return socketPath;
        },
        resolve: (baseUrl: string) =>
          resolveNativeHolderSocketPath({ ...args, baseUrl, env }),
      };
    }

    it("reattaches to the same CLI after the proxy came back on another port", async () => {
      const { named, resolve } = resolver({
        BB_NATIVE_TERMINAL_SCOPE_URL: SERVER_URL,
      });
      named(SERVER_URL);
      const started = resolve(PROXY_URL);
      const held = startHolder(started, ECHO_LOOP);
      const first = await attach(started);
      const pid = (await first.waitFor(/started:(\d+)/u))[1];
      first.socket.destroy();

      const second = await attach(resolve("http://127.0.0.1:51999"));
      second.type("again\r");
      await second.waitFor(new RegExp(`got:again:${pid}`, "u"));
      second.type("\u0004");
      await expect(held).resolves.toBe(7);
    });

    it("finds a live CLI that was started under the proxy URL instead of starting a second one", async () => {
      const { named, resolve } = resolver({
        BB_NATIVE_TERMINAL_SCOPE_URL: SERVER_URL,
      });
      const unscoped = named(PROXY_URL);
      const held = startHolder(unscoped, ECHO_LOOP);
      const client = await attach(unscoped);
      await client.waitFor(/started:/u);

      expect(resolve(PROXY_URL)).toBe(unscoped);

      client.type("\u0004");
      await expect(held).resolves.toBe(7);
      expect(resolve(PROXY_URL)).toBe(named(SERVER_URL));
    });

    it("never resolves to another server's CLI", async () => {
      const { named, resolve } = resolver({
        BB_NATIVE_TERMINAL_SCOPE_URL: "http://127.0.0.1:38999",
      });
      const live = named(SERVER_URL);
      const held = startHolder(live, ECHO_LOOP);
      const client = await attach(live);
      await client.waitFor(/started:/u);

      expect(resolve(PROXY_URL)).toBe(named("http://127.0.0.1:38999"));

      client.type("\u0004");
      await expect(held).resolves.toBe(7);
    });

    it("uses the bb URL itself when the daemon named no server", () => {
      const { named, resolve } = resolver({});
      expect(resolve(PROXY_URL)).toBe(named(PROXY_URL));
    });
  });

  it("falls back to the temp dir when the home path is too long for a unix socket", () => {
    const socketPath = nativeHolderSocketPath({
      home: `/Users/${"x".repeat(120)}`,
      threadId: "thr_abc",
      tmpDir: "/tmp",
      baseUrl: "http://127.0.0.1:38886",
    });
    expect(socketPath.startsWith("/tmp/bb-native-terminals/thr_abc-")).toBe(
      true,
    );
  });
});
