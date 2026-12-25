import { experimental_spawnHostProcess as spawn } from "@get-bb/plugin-sdk/process";
import { Readable, Writable } from "node:stream";
import { rm, writeFile } from "node:fs/promises";
import { makeChromiumTempDir } from "../vitest.chromium.js";
import { join } from "node:path";

export interface ChromiumTouchPage {
  evaluate<T>(expression: string): Promise<T>;
  tap(x: number, y: number): Promise<void>;
  hover(x: number, y: number): Promise<void>;
  key(key: "Tab" | "Enter" | " "): Promise<void>;
  screenshotPng(): Promise<string>;
}

interface CdpResponse {
  id?: number;
  sessionId?: string;
  result?: unknown;
  error?: { message: string };
}

const KEY_EVENTS = {
  Tab: { code: "Tab", windowsVirtualKeyCode: 9, text: undefined },
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  " ": { code: "Space", windowsVirtualKeyCode: 32, text: " " },
} as const;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error("Unexpected CDP result shape");
  }
  return Object.fromEntries(Object.entries(value));
}

export async function withChromiumTouchPage<T>(
  options: {
    chromiumPath: string;
    html: string;
    blinkSettings: string;
    windowWidth: number;
    touchEmulation?: boolean;
  },
  run: (page: ChromiumTouchPage) => Promise<T>,
): Promise<T> {
  const { dir, env } = await makeChromiumTempDir("bb-touch-");
  const pagePath = join(dir, "page.html");
  await writeFile(pagePath, options.html);
  const child = spawn(
    options.chromiumPath,
    [
      "--headless",
      `--user-data-dir=${join(dir, "profile")}`,
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--no-first-run",
      "--hide-scrollbars",
      options.blinkSettings,
      `--window-size=${options.windowWidth},844`,
      "--remote-debugging-pipe",
      "about:blank",
    ],
    { env, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const commands = child.stdio[3];
  const events = child.stdio[4];
  if (!(commands instanceof Writable) || !(events instanceof Readable)) {
    child.kill();
    throw new Error("Chromium debugging pipes unavailable");
  }
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let nextId = 1;
  let buffered = "";
  events.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let end = buffered.indexOf("\0");
    while (end >= 0) {
      const raw = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      end = buffered.indexOf("\0");
      const message: CdpResponse = JSON.parse(raw);
      if (message.id === undefined) continue;
      const waiter = pending.get(message.id);
      if (waiter === undefined) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });
  const send = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      commands.write(
        `${JSON.stringify({ id, method, params, sessionId })}\0`,
      );
    });
  };
  try {
    const created = readRecord(
      await send("Target.createTarget", { url: "about:blank" }),
    );
    const attached = readRecord(
      await send("Target.attachToTarget", {
        targetId: created.targetId,
        flatten: true,
      }),
    );
    const sessionId = String(attached.sessionId);
    const session = (method: string, params: Record<string, unknown> = {}) =>
      send(method, params, sessionId);
    await session("Page.enable");
    await session("Page.navigate", { url: `file://${pagePath}` });
    const evaluate = async <R>(expression: string): Promise<R> => {
      const response = readRecord(
        await session("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        }),
      );
      if (response.exceptionDetails !== undefined) {
        throw new Error(JSON.stringify(response.exceptionDetails));
      }
      const result = readRecord(response.result);
      return result.value as R;
    };
    let pageLoaded = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      let ready = false;
      try {
        ready = await evaluate<boolean>(
          'location.protocol === "file:" && document.readyState === "complete" && (document.body?.children.length ?? 0) > 0',
        );
      } catch {
        ready = false;
      }
      if (ready) {
        pageLoaded = true;
        break;
      }
      await delay(50);
    }
    if (!pageLoaded) {
      throw new Error(`Timed out waiting for ${pagePath} to load in Chromium`);
    }
    if (options.touchEmulation ?? true) {
      await session("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 1,
      });
    }
    return await run({
      evaluate,
      async tap(x, y) {
        await session("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x, y }],
        });
        await delay(40);
        await session("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        await delay(60);
      },
      async hover(x, y) {
        await session("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y,
        });
        await delay(40);
      },
      async screenshotPng() {
        const shot = readRecord(
          await session("Page.captureScreenshot", { format: "png" }),
        );
        return String(shot.data);
      },
      async key(key) {
        const spec = KEY_EVENTS[key];
        const base = {
          key,
          code: spec.code,
          windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
        };
        await session("Input.dispatchKeyEvent", {
          ...base,
          type: spec.text === undefined ? "rawKeyDown" : "keyDown",
          ...(spec.text === undefined ? {} : { text: spec.text }),
        });
        await session("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
        await delay(60);
      },
    });
  } finally {
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
    child.kill("SIGKILL");
    await exited;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}
