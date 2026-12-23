import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BbAppProcess, startBbAppProcess } from "../src/bb-process.js";
import { stopOwnedRuntimeProcess } from "../src/owned-runtime-shutdown.js";
import {
  readOwnedRuntimePidFile,
  reapStaleOwnedRuntime,
  writeOwnedRuntimePidFile,
} from "../src/owned-runtime-supervisor.js";

let userDataPath: string;
let runtime: BbAppProcess;

beforeEach(async () => {
  userDataPath = mkdtempSync(join(tmpdir(), "bb-owned-runtime-"));
  const bridgePath = join(userDataPath, "bridge.mjs");
  writeFileSync(
    bridgePath,
    'setInterval(() => {}, 1000);\nprocess.send?.({ type: "started" });\n',
  );
  runtime = startBbAppProcess({
    bridgePath,
    cwd: userDataPath,
    env: { PATH: process.env.PATH },
    logLineLimit: 10,
    runtime: {
      executablePath: process.execPath,
      kind: "direct",
      mode: "node",
    },
  });
  const started = new Promise((resolve) =>
    runtime.childProcess.once("message", resolve),
  );
  await writeOwnedRuntimePidFile({
    bridgePath,
    pid: runtime.pid,
    serverUrl: "http://127.0.0.1:1",
    userDataPath,
  });
  await started;
});

afterEach(async () => {
  runtime.childProcess.kill("SIGKILL");
  await runtime.exit;
  rmSync(userDataPath, { recursive: true, force: true });
});

function stopWith(stop: BbAppProcess["stop"]): Promise<void> {
  return stopOwnedRuntimeProcess({
    bbProcess: { ...runtime, stop },
    ownership: "spawned",
    userDataPath,
  });
}

function reapOnNextLaunch() {
  return reapStaleOwnedRuntime({
    signal: "SIGTERM",
    timeoutMs: 5_000,
    userDataPath,
  });
}

describe.skipIf(process.platform === "win32")("stopOwnedRuntimeProcess", () => {
  it("lets the next launch stop a runtime whose shutdown failed", async () => {
    await expect(
      stopWith(async () => {
        throw new Error("stop failed");
      }),
    ).rejects.toThrow("stop failed");

    expect(await reapOnNextLaunch()).toEqual({
      kind: "reaped",
      pid: runtime.pid,
    });
  });

  it("lets the next launch stop a runtime that outlived the kill timeout", async () => {
    await stopWith(async () => {});

    expect(await reapOnNextLaunch()).toEqual({
      kind: "reaped",
      pid: runtime.pid,
    });
  });

  it("forgets a runtime that stopped", async () => {
    await stopWith(runtime.stop);

    expect(await readOwnedRuntimePidFile({ userDataPath })).toBeNull();
  });
});
