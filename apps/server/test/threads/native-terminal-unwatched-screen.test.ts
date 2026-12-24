import { readFileSync } from "node:fs";
import { getNativeTerminalThread, getThread } from "@bb/db";
import {
  hostDaemonServerWsMessageSchema,
  type HostDaemonServerWsMessage,
} from "@bb/host-daemon-contract";
import { threadResponseSchema } from "@bb/server-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { sendNativeTerminalMessage } from "../../src/services/threads/native-terminal-threads.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
} from "../helpers/seed.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";

const BORDER = "─".repeat(40);
const IDLE = `\u001b[2J\u001b[1;1H⏺ ok\r\n${BORDER}\r\n❯\u00a0\r\n${BORDER}\r\n  Sonnet 5.5\u001b[3;3H`;
const DRAFT = "\u001b[3;1H\u001b[2K❯\u00a0half a thought";
const NOTICE = "[bb notice] A child finished";
const PASTE = /^\u001b\[200~([\s\S]*)\u001b\[201~$/u;
const codexIdle = z
  .object({
    idle: z.object({ chunks: z.array(z.object({ dataBase64: z.string() })) }),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          "../fixtures/native-terminal/codex-prompt-sessions.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  )
  .idle.chunks.map(({ dataBase64 }) =>
    Buffer.from(dataBase64, "base64").toString("utf8"),
  )
  .join("");
const CODEX_DRAFT =
  "\u001b[33;1H\u001b[2K\u001b[1m›\u001b[22m half a thought\u001b[33;3H";

const harnesses: TestAppHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.cleanup();
});

async function openTerminal(firstSeq: number) {
  const harness = await createTestAppHarness({});
  harnesses.push(harness);
  const { host, session } = seedHostSession(harness.deps, {
    id: "native-host",
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/native-project",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    path: "/tmp/native-workspace",
    projectId: project.id,
    status: "ready",
  });
  const service = harness.deps.terminalSessions;
  const buffer: { seq: number; dataBase64: string }[] = [];
  const inputs: string[] = [];
  const state = { open: "", promptRow: 3, watched: false };
  const draw = (text: string) => {
    const chunk = {
      seq: firstSeq + buffer.length,
      dataBase64: Buffer.from(text).toString("base64"),
    };
    buffer.push(chunk);
    if (state.watched) {
      void service.handleDaemonTerminalMessage({
        hostId: host.id,
        sessionId: session.id,
        message: { type: "terminal.output", terminalId: state.open, chunk },
      });
    }
  };
  const answer = (message: HostDaemonServerWsMessage) => {
    if (message.type === "terminal.open") {
      state.open = message.terminalId;
      void service.handleDaemonTerminalMessage({
        hostId: host.id,
        sessionId: session.id,
        message: {
          type: "terminal.opened",
          requestId: message.requestId,
          terminalId: message.terminalId,
          shell: "/bin/zsh",
          title: "zsh",
          initialCwd: "/tmp/native-workspace",
          cols: message.cols,
          rows: message.rows,
        },
      });
    } else if (message.type === "terminal.attach") {
      const chunks = buffer.filter(({ seq }) => seq >= message.sinceSeq);
      const nextSeq = firstSeq + buffer.length;
      void service.handleDaemonTerminalMessage({
        hostId: host.id,
        sessionId: session.id,
        message: {
          type: "terminal.replay",
          requestId: message.requestId,
          terminalId: message.terminalId,
          chunks,
          replayStartSeq: chunks[0]?.seq ?? nextSeq,
          nextSeq,
        },
      });
    } else if (message.type === "terminal.input") {
      const text = Buffer.from(message.dataBase64, "base64").toString("utf8");
      inputs.push(text);
      const pasted = PASTE.exec(text);
      if (pasted !== null) {
        draw(`\u001b[${state.promptRow};1H\u001b[2K❯\u00a0${pasted[1]}`);
      }
    }
  };
  harness.hub.registerDaemon(session.id, host.id, {
    close: vi.fn(),
    send: (data: string) => {
      const message = hostDaemonServerWsMessageSchema.parse(JSON.parse(data));
      setImmediate(() => answer(message));
    },
  });
  const response = await harness.app.request("/api/v1/threads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: project.id,
      providerId: "claude-code",
      origin: "cli",
      input: [{ type: "text", text: "Coordinate the child threads" }],
      environment: { type: "reuse", environmentId: environment.id },
      nativeTerminal: true,
    }),
  });
  expect(response.status).toBe(201);
  const thread = threadResponseSchema.parse(await readJson(response));
  await vi.waitFor(() => {
    expect(getThread(harness.db, thread.id)?.status).toBe("idle");
    expect(getNativeTerminalThread(harness.db, thread.id)).toMatchObject({
      terminalSessionId: state.open,
    });
  }, 5_000);
  return {
    draw,
    inputs,
    notify: () =>
      sendNativeTerminalMessage(harness.deps, {
        threadId: thread.id,
        pastes: [NOTICE],
        requireEmptyInputBox: true,
      }),
    screen: () =>
      service.readTerminalScreen({ terminalId: state.open, query: {} }),
    state,
  };
}

describe("a native terminal nobody is watching", () => {
  it("takes a notice at its idle prompt though it was never opened in a viewer", async () => {
    const terminal = await openTerminal(0);
    terminal.draw(IDLE);
    await terminal.notify();
    await vi.waitFor(() => expect(terminal.inputs).toHaveLength(2));
    expect(terminal.inputs.map((input) => PASTE.exec(input)?.[1])).toEqual([
      NOTICE,
      undefined,
    ]);
    expect(terminal.inputs[1]).toBe("\r");
  });

  it("shows its current screen though it was never opened in a viewer", async () => {
    const terminal = await openTerminal(0);
    terminal.draw(IDLE);
    expect((await terminal.screen()).rows[0]).toBe("⏺ ok");
  });

  it("refuses a notice while a draft is typed", async () => {
    const terminal = await openTerminal(0);
    terminal.draw(IDLE + DRAFT);
    await expect(terminal.notify()).rejects.toMatchObject({
      body: { code: "native_terminal_input_occupied" },
    });
    expect(terminal.inputs).toEqual([]);
  });

  it.each([0, 6_911])(
    "tells a dim placeholder from a draft when its output starts at %i",
    async (firstSeq) => {
      const terminal = await openTerminal(firstSeq);
      terminal.state.promptRow = 33;
      terminal.draw(codexIdle);
      terminal.draw(CODEX_DRAFT);
      await expect(terminal.notify()).rejects.toMatchObject({
        body: { code: "native_terminal_input_occupied" },
      });
      expect(terminal.inputs).toEqual([]);
      terminal.draw(codexIdle);
      await terminal.notify();
      expect(PASTE.exec(terminal.inputs[0] ?? "")?.[1]).toBe(NOTICE);
    },
  );

  it("sees a draft typed after its viewer left", async () => {
    const terminal = await openTerminal(0);
    terminal.state.watched = true;
    terminal.draw(IDLE);
    expect((await terminal.screen()).rows[2]).toBe("❯");
    terminal.state.watched = false;
    terminal.draw(DRAFT);
    await expect(terminal.notify()).rejects.toMatchObject({
      body: { code: "native_terminal_input_occupied" },
    });
    expect((await terminal.screen()).rows[2]).toBe("❯\u00a0half a thought");
    expect(terminal.inputs).toEqual([]);
    terminal.state.watched = true;
    terminal.draw(IDLE);
    await terminal.notify();
    expect(PASTE.exec(terminal.inputs[0] ?? "")?.[1]).toBe(NOTICE);
  });
});
