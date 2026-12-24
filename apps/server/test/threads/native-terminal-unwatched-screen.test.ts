import { readFileSync } from "node:fs";
import { getNativeTerminalThread, getThread } from "@bb/db";
import {
  hostDaemonServerWsMessageSchema,
  type HostDaemonServerWsMessage,
} from "@bb/host-daemon-contract";
import {
  terminalServerMessageSchema,
  threadResponseSchema,
} from "@bb/server-contract";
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
  const state = { open: "", promptRow: 3, oldest: 0, watched: false };
  let held: (() => void)[] | null = null;
  const deliver = (chunk: { seq: number; dataBase64: string }) =>
    void service.handleDaemonTerminalMessage({
      hostId: host.id,
      sessionId: session.id,
      message: { type: "terminal.output", terminalId: state.open, chunk },
    });
  const draw = (text: string) => {
    const chunk = {
      seq: firstSeq + buffer.length,
      dataBase64: Buffer.from(text).toString("base64"),
    };
    buffer.push(chunk);
    if (state.watched) deliver(chunk);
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
      const chunks = buffer.filter(
        ({ seq }) => seq >= Math.max(message.sinceSeq, state.oldest),
      );
      const nextSeq = firstSeq + buffer.length;
      const send = () =>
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
      if (held === null) send();
      else held.push(send);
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
    attachViewer: () => {
      const sent: string[] = [];
      service.attachBrowserTerminal({
        outputAcks: false,
        resizeAcks: false,
        socket: { close: () => {}, send: (data: string) => sent.push(data) },
        sinceSeq: 0,
        terminalId: state.open,
      });
      return () =>
        sent
          .map((data) => terminalServerMessageSchema.parse(JSON.parse(data)))
          .flatMap((message) =>
            message.type === "session-updated" &&
            message.session.attachLiveFrame
              ? [message.session.attachLiveFrame.seq]
              : [],
          );
    },
    deliverAgain: (seq: number) => {
      const chunk = buffer.find((sent) => sent.seq === seq);
      if (chunk === undefined) throw new Error(`nothing drawn at ${seq}`);
      deliver(chunk);
    },
    draw,
    firstLiveFrame: () =>
      service.getTerminal({ terminalId: state.open }).firstLiveFrame?.seq,
    holdAnswers: async (ask: () => void, count: number) => {
      const answers: (() => void)[] = [];
      held = answers;
      ask();
      await vi.waitFor(() => expect(answers).toHaveLength(count));
      held = null;
      return () => {
        for (const send of answers) send();
      };
    },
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

  it("refuses a notice when a draft arrives while its screen is being read", async () => {
    const terminal = await openTerminal(0);
    terminal.state.watched = true;
    terminal.draw(IDLE);
    let notice = Promise.resolve();
    const answer = await terminal.holdAnswers(() => {
      notice = terminal.notify().then(() => {});
      notice.catch(() => {});
    }, 1);
    terminal.draw(DRAFT);
    answer();
    await expect(notice).rejects.toMatchObject({
      body: { code: "native_terminal_input_occupied" },
    });
    expect(terminal.inputs).toEqual([]);
  });

  it("draws each output once when reads overlap and live output follows", async () => {
    const terminal = await openTerminal(0);
    terminal.state.watched = true;
    terminal.draw("a");
    terminal.state.watched = false;
    terminal.draw("b");
    let reads: ReturnType<typeof terminal.screen>[] = [];
    const answer = await terminal.holdAnswers(() => {
      reads = [terminal.screen(), terminal.screen(), terminal.screen()];
    }, 3);
    answer();
    const screens = await Promise.all(reads);
    expect(screens.map(({ rows }) => rows[0])).toEqual(["ab", "ab", "ab"]);
    terminal.deliverAgain(1);
    terminal.state.watched = true;
    terminal.draw("c");
    expect((await terminal.screen()).rows[0]).toBe("abc");
  });

  it("recovers when live output skips ahead of the read", async () => {
    const terminal = await openTerminal(0);
    terminal.draw("a");
    let read = terminal.screen();
    expect((await read).rows[0]).toBe("a");
    terminal.draw("b");
    const answer = await terminal.holdAnswers(() => {
      read = terminal.screen();
    }, 1);
    terminal.draw("c");
    terminal.state.watched = true;
    terminal.draw("d");
    answer();
    expect((await read).rows[0]).toBe("ab");
    expect((await terminal.screen()).rows[0]).toBe("abcd");
  });

  it("leaves out old output when the agent no longer has what followed it", async () => {
    const terminal = await openTerminal(0);
    terminal.state.watched = true;
    terminal.draw("old");
    terminal.state.watched = false;
    terminal.draw("lost");
    terminal.draw("new");
    terminal.state.oldest = 2;
    const screen = await terminal.screen();
    expect(screen.rows[0]).toBe("new");
    expect(screen.truncated).toBe(true);
  });

  it.each(["before", "after"])(
    "counts only new output as live for a viewer answered %s the read",
    async (answered) => {
      const terminal = await openTerminal(0);
      terminal.draw("a");
      terminal.draw("b");
      let liveFrames: () => number[] = () => [];
      const answerViewer = await terminal.holdAnswers(() => {
        liveFrames = terminal.attachViewer();
      }, 1);
      if (answered === "before") answerViewer();
      expect((await terminal.screen()).rows[0]).toBe("ab");
      expect(liveFrames()).toEqual([]);
      expect(terminal.firstLiveFrame()).toBeUndefined();
      terminal.draw("c");
      expect((await terminal.screen()).rows[0]).toBe("abc");
      if (answered === "after") answerViewer();
      await vi.waitFor(() => expect(liveFrames()).toEqual([2]));
      expect(terminal.firstLiveFrame()).toBe(2);
      terminal.deliverAgain(2);
      expect((await terminal.screen()).rows[0]).toBe("abc");
      expect(liveFrames()).toEqual([2]);
    },
  );
});
