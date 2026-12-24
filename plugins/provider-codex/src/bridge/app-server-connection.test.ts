import { createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CodexAppServerExitedError,
  createCodexAppServerConnection,
  type CodexAppServerConnection,
  type CodexAppServerExitInfo,
  type CodexAppServerRequestResponder,
} from "./app-server-connection.js";

const EPIPE_PAYLOAD_SIZE = 1024 * 1024;

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve(value) {
      resolvePromise?.(value);
    },
  };
}

async function stopConnection(
  connection: CodexAppServerConnection,
  exit: Promise<CodexAppServerExitInfo>,
): Promise<void> {
  await connection.kill();
  await exit;
}

function childRequestLine(): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id: "child-request",
    method: "fixture/approval",
    params: {},
  })}\n`;
}

describe("codex app-server connection", () => {
  it("reads Unicode separators inside a JSON-RPC response", async () => {
    const text = "first\u2028second\u2029third";
    const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text } });
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: [
        "-e",
        'process.stdin.once("data", () => process.stdout.end(Buffer.from(process.argv[1], "hex")));',
        Buffer.from(reply + "\r\n").toString("hex"),
      ],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification: () => undefined,
      onRequest: () => undefined,
      onExit: () => undefined,
    });
    try {
      await expect(
        connection.request({
          method: "thread/fork",
          resultSchema: z.object({ text: z.string() }),
          timeoutMs: 2_000,
        }),
      ).resolves.toEqual({ text });
    } finally {
      await connection.kill();
    }
  });

  it("allows stdin shutdown cleanup before terminating the provider", async () => {
    const ready = deferred<void>();
    const exited = deferred<CodexAppServerExitInfo>();
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: [
        "-e",
        [
          "process.stdin.resume();",
          'process.stdin.on("end", () => {',
          'setTimeout(() => { process.stderr.write("cleanup finished"); process.exit(0); }, 100);',
          "});",
          'process.stdout.write(JSON.stringify({method: "ready"}) + "\\n");',
        ].join(""),
      ],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification: () => ready.resolve(),
      onRequest: () => undefined,
      onExit: exited.resolve,
    });
    try {
      await ready.promise;
      await connection.kill();
      await expect(exited.promise).resolves.toMatchObject({
        code: 0,
        signal: null,
        stderrTail: "cleanup finished",
      });
    } finally {
      await connection.kill();
    }
  });

  it("forces termination when a provider ignores stdin shutdown and SIGTERM", async ({
    skip,
  }) => {
    skip(process.platform === "win32", "Windows has no SIGTERM or SIGKILL");
    const ready = deferred<void>();
    const exited = deferred<CodexAppServerExitInfo>();
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: [
        "-e",
        [
          "process.stdin.resume();",
          'process.on("SIGTERM", () => {});',
          "setInterval(() => {}, 1000);",
          'process.stdout.write(JSON.stringify({method: "ready"}) + "\\n");',
        ].join(""),
      ],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification: () => ready.resolve(),
      onRequest: () => undefined,
      onExit: exited.resolve,
    });
    try {
      await ready.promise;
      await connection.kill();
      await expect(exited.promise).resolves.toMatchObject({
        code: null,
        signal: "SIGKILL",
      });
    } finally {
      await connection.kill();
    }
  }, 10_000);

  it("ignores late approval replies and rejects new requests during graceful shutdown", async () => {
    const ready = deferred<() => void>();
    const exited = deferred<CodexAppServerExitInfo>();
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: [
        "-e",
        [
          "process.stdin.resume();",
          'process.stdin.on("end", () => setTimeout(() => process.exit(0), 150));',
          `process.stdout.write(${JSON.stringify(childRequestLine())});`,
        ].join(""),
      ],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification: () => undefined,
      onRequest: (_method, _params, responder) =>
        ready.resolve(() => responder.result({ decision: "accept" })),
      onExit: exited.resolve,
    });
    try {
      const reply = await ready.promise;
      const stopped = connection.kill();
      reply();
      await expect(
        connection.request({
          method: "thread/start",
          resultSchema: z.unknown(),
        }),
      ).rejects.toThrow(/not running/);
      await stopped;
      await expect(exited.promise).resolves.toMatchObject({
        code: 0,
        signal: null,
        stderrTail: "",
      });
    } finally {
      await connection.kill();
    }
  });

  it("offers SIGTERM cleanup when a provider does not exit on EOF", async ({
    skip,
  }) => {
    skip(process.platform === "win32", "Windows has no SIGTERM handlers");
    const ready = deferred<void>();
    const exited = deferred<CodexAppServerExitInfo>();
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: [
        "-e",
        [
          "process.stdin.resume();",
          "setInterval(() => {}, 1000);",
          'process.on("SIGTERM", () => { process.stderr.write("terminated cleanly"); process.exit(0); });',
          'process.stdout.write(JSON.stringify({method: "ready"}) + "\\n");',
        ].join(""),
      ],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification: () => ready.resolve(),
      onRequest: () => undefined,
      onExit: exited.resolve,
    });
    try {
      await ready.promise;
      await connection.kill();
      await expect(exited.promise).resolves.toMatchObject({
        code: 0,
        signal: null,
        stderrTail: "terminated cleanly",
      });
    } finally {
      await connection.kill();
    }
  });

  it("preserves final output and exit details while stdio drains", async () => {
    const exited = deferred<CodexAppServerExitInfo>();
    const descendantReady = deferred<Socket>();
    const approvalRequested = deferred<CodexAppServerRequestResponder>();
    const childExitObserved = deferred<void>();
    const gateServer = createServer((socket) => {
      socket.once("data", () => {
        descendantReady.resolve(socket);
      });
    });
    await new Promise<void>((resolve, reject) => {
      gateServer.once("error", reject);
      gateServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = gateServer.address();
    if (address === null || typeof address === "string") {
      await new Promise<void>((resolve) => gateServer.close(() => resolve()));
      throw new Error("Expected TCP gate address");
    }

    const lateResponseLine = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { thread: { id: "thread-from-final-output" } },
    })}\n`;
    const descendantScript = [
      'const net = require("node:net");',
      `const line = ${JSON.stringify(lateResponseLine)};`,
      `const control = net.connect(${address.port}, "127.0.0.1", () => {`,
      '  control.write("ready");',
      "});",
      'control.on("error", () => process.exit(1));',
      'control.once("data", () => {',
      "  process.stdout.write(line, () => process.exit(0));",
      "});",
      'control.once("close", () => process.exit(0));',
    ].join("");
    const childScript = [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, ["-e", ${JSON.stringify(descendantScript)}], { stdio: ["ignore", 1, "ignore"], detached: process.platform === "win32" });`,
      'process.stdin.once("data", () => {',
      '  process.stderr.write("fixture stderr\\n", () => {',
      `    process.stdout.write(${JSON.stringify(childRequestLine())}, () => {`,
      "      process.exit(7);",
      "    });",
      "  });",
      "});",
    ].join("");

    let controlSocket: Socket | undefined;
    let fakeSetTimeout: typeof setTimeout | undefined;
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: ["-e", childScript],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification: () => undefined,
      onRequest: (_method, _params, responder) => {
        approvalRequested.resolve(responder);
      },
      onExit: exited.resolve,
    });

    try {
      controlSocket = await descendantReady.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fakeSetTimeout = globalThis.setTimeout;
      const wrappedSetTimeout = fakeSetTimeout;
      globalThis.setTimeout = Object.assign(
        (...args: Parameters<typeof setTimeout>) => {
          const timer = wrappedSetTimeout(...args);
          if (args[1] === 1_000) {
            childExitObserved.resolve();
          }
          return timer;
        },
        wrappedSetTimeout,
      );

      const responsePromise = connection.request({
        method: "thread/start",
        resultSchema: z.object({
          thread: z.object({ id: z.string() }),
        }),
      });
      const [responder] = await Promise.all([
        approvalRequested.promise,
        childExitObserved.promise,
      ]);
      expect(connection.exited).toBe(false);
      responder.result({ decision: "accept" });
      vi.advanceTimersByTime(500);
      controlSocket.write("flush");

      await expect(responsePromise).resolves.toEqual({
        thread: { id: "thread-from-final-output" },
      });
      await expect(exited.promise).resolves.toEqual({
        code: 7,
        signal: null,
        stderrTail:
          process.platform === "win32"
            ? expect.stringMatching(
                /^fixture stderr(\nstdin failed \(EPIPE\): write EPIPE)?$/u,
              )
            : "fixture stderr",
        spawnFailed: false,
      });
    } finally {
      if (fakeSetTimeout !== undefined) {
        globalThis.setTimeout = fakeSetTimeout;
      }
      vi.useRealTimers();
      controlSocket?.destroy();
      await stopConnection(connection, exited.promise);
      await new Promise<void>((resolve) => gateServer.close(() => resolve()));
    }
  }, 30_000);

  it("preserves a natural exit status when EPIPE precedes exit", async () => {
    const exited = deferred<CodexAppServerExitInfo>();
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: [
        "-e",
        'process.stderr.write("fixture stderr\\n"); process.exit(7);',
      ],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification: () => undefined,
      onRequest: () => undefined,
      onExit: exited.resolve,
    });

    try {
      await expect(
        connection.request({
          method: "thread/start",
          params: { payload: "x".repeat(EPIPE_PAYLOAD_SIZE) },
          resultSchema: z.unknown(),
        }),
      ).rejects.toThrow(/codex app-server exited \(code 7, signal null\)/);
      await expect(exited.promise).resolves.toMatchObject({
        code: 7,
        signal: null,
        stderrTail: expect.stringContaining("fixture stderr"),
        spawnFailed: false,
      });
    } finally {
      await stopConnection(connection, exited.promise);
    }
  }, 30_000);

  it("makes a broken child stdin immediately terminal", async ({ skip }) => {
    skip(
      process.platform === "win32",
      "a live Windows child cannot close its inherited stdin pipe",
    );
    const ready = deferred<void>();
    const exited = deferred<CodexAppServerExitInfo>();
    const connection = createCodexAppServerConnection({
      command: process.execPath,
      args: [
        "-e",
        [
          'require("node:fs").closeSync(0);',
          `process.stdout.write(${JSON.stringify(
            `${JSON.stringify({ jsonrpc: "2.0", method: "ready" })}\n`,
          )});`,
          'process.on("SIGTERM", () => {});',
          "setTimeout(() => process.exit(0), 1000);",
        ].join(""),
      ],
      cwd: process.cwd(),
      env: process.env,
      recordThreadId: null,
      onNotification(method) {
        if (method === "ready") ready.resolve();
      },
      onRequest: () => undefined,
      onExit: exited.resolve,
    });

    try {
      await ready.promise;
      const pendingRequest = connection.request({
        method: "thread/start",
        params: { payload: "x".repeat(EPIPE_PAYLOAD_SIZE) },
        resultSchema: z.unknown(),
      });
      await expect(
        Promise.race([
          pendingRequest,
          delay(500).then(() => {
            throw new Error(
              "Codex request remained pending after stdin closed",
            );
          }),
        ]),
      ).rejects.toBeInstanceOf(CodexAppServerExitedError);
      expect(connection.exited).toBe(true);
      await expect(
        connection.request({
          method: "thread/resume",
          resultSchema: z.unknown(),
        }),
      ).rejects.toBeInstanceOf(CodexAppServerExitedError);
      await expect(exited.promise).resolves.toMatchObject({
        code: null,
        signal: "SIGKILL",
        stderrTail: expect.stringMatching(/stdin failed \(EPIPE\)/),
        spawnFailed: false,
      });
    } finally {
      await stopConnection(connection, exited.promise);
    }
  }, 30_000);
});
