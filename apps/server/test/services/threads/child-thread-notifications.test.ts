import { readFileSync } from "node:fs";
import { nativeCompletionScreenExcerpt } from "../../../src/services/threads/child-thread-notifications.js";
import { reportNativeTerminalActivityRequestSchema } from "@bb/server-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNativeTerminalThread, createTerminalSession, setNativeTerminalThreadTerminal, listNativeParentNotices, getThread, getNativeTerminalThread } from "@bb/db";
import { seedEvent, seedThread, seedThreadFixture } from "../../helpers/seed.js";
import { turnScope } from "@bb/domain";
import { answerTerminalReads } from "../../helpers/terminal-replay.js";
import { withTestHarness, type TestAppHarness } from "../../helpers/test-app.js";
import { recordNativeTerminalActivity } from "../../../src/services/threads/native-terminal-activity.js";
import { applyLoggedThreadLifecycleEvent } from "../../../src/services/threads/lifecycle-outcome.js";

async function nativeChildFixture(harness: TestAppHarness, policy: "auto" | "off" | "stuck", oldOutput?: string) {
  const { thread: parent, host, session, project, environment } = seedThreadFixture(harness, { thread: { status: "active" } });
  let nextSeq = 1;
  const child = seedThread(harness.deps, { projectId: project.id, environmentId: environment.id, parentThreadId: parent.id, parentNotifications: policy, title: "Native worker" });
  if (oldOutput !== undefined) seedEvent(harness.deps, {
    threadId: child.id,
    environmentId: environment.id,
    providerThreadId: "old-chat",
    scope: turnScope("old-turn"),
    sequence: 1,
    type: "item/completed",
    data: { item: { type: "agentMessage", id: "old-answer", text: oldOutput } },
  });
  for (const thread of [parent, child]) {
    createNativeTerminalThread(harness.db, { threadId: thread.id, providerId: thread.providerId, nativeSessionId: `native-${thread.id}`, initialPrompt: thread.id === parent.id ? "Coordinate children" : null, initialImages: [], model: null });
    if (thread.id === parent.id) continue;
    const terminal = createTerminalSession(harness.db, { cols: 80, rows: 24, environmentId: environment.id, hostId: host.id, daemonSessionId: session.id, initialCwd: "/tmp", status: "running", threadId: thread.id, title: "Native" });
    setNativeTerminalThreadTerminal(harness.db, { threadId: thread.id, terminalSessionId: terminal.id });
    harness.deps.terminalSessions.handleDaemonTerminalMessage({ hostId: host.id, sessionId: session.id, message: { type: "terminal.output", terminalId: terminal.id, chunk: { seq: 0, dataBase64: Buffer.from("\u001b[2J").toString("base64") } } });
    answerTerminalReads(harness, { hostId: host.id, nextSeq: () => nextSeq, sessionId: session.id, terminalId: terminal.id });
    await harness.deps.terminalSessions.readTerminalScreen({ terminalId: terminal.id, query: {} });
  }
  return { parent, child, host, session, setNextSeq: (value: number) => { nextSeq = value; } };
}

afterEach(() => vi.useRealTimers());

describe("native child turn notifications", () => {
  it.each([
    { reply: "NEW-REPLY", rows: ["SCREEN-REPLY"], expected: "NEW-REPLY" },
    { reply: undefined, rows: ["SCREEN-REPLY"], expected: "SCREEN-REPLY" },
    { reply: undefined, rows: [], expected: "Native worker turn ended." },
  ])("ignores persisted chat output for native completion ($expected)", async ({ reply, rows, expected }) => {
    await withTestHarness(async (harness) => {
      const { parent, child } = await nativeChildFixture(harness, "auto", "OLD-OUTPUT");
      const read = vi.spyOn(harness.deps.terminalSessions, "readTerminalScreen").mockResolvedValue({
        rows, cursor: { row: 0, col: 0 }, cols: 80, gridRows: 24, truncated: false, complete: true,
      });
      vi.useFakeTimers();
      recordNativeTerminalActivity(harness.deps, { confirms: true, state: "working", threadId: child.id });
      recordNativeTerminalActivity(harness.deps, {
        confirms: true, state: "idle", threadId: child.id,
        ...(reply === undefined ? {} : { lastAssistantText: reply }),
      });
      await vi.advanceTimersByTimeAsync(2100);
      const notices = listNativeParentNotices(harness.db, parent.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).toContain(expected);
      expect(notices[0]?.text).not.toContain("OLD-OUTPUT");
      if (reply !== undefined) expect(read).not.toHaveBeenCalled();
    });
  });

  it.each(["auto", "off", "stuck"] as const)("bounds a stalled screen read under %s policy", async (policy) => {
    await withTestHarness(async (harness) => {
      const { parent, child } = await nativeChildFixture(harness, policy);
      const read = vi.spyOn(harness.deps.terminalSessions, "readTerminalScreen").mockImplementation(() => new Promise(() => {}));
      vi.useFakeTimers();
      recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state: "working" });
      recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state: "idle" });
      await vi.advanceTimersByTimeAsync(3_100);
      const notices = listNativeParentNotices(harness.db, parent.id);
      expect(notices).toHaveLength(policy === "auto" ? 1 : 0);
      if (policy === "auto") expect(notices[0]?.text).toContain("Native worker turn ended.");
      recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state: "idle" });
      await vi.advanceTimersByTimeAsync(3_100);
      expect(listNativeParentNotices(harness.db, parent.id)).toHaveLength(policy === "auto" ? 1 : 0);
      read.mockRestore();
    });
  });

  it("includes the last six nonempty visible screen lines", async () => {
    await withTestHarness(async (harness) => {
      const { parent, child, host, session, setNextSeq } = await nativeChildFixture(harness, "auto");
      const terminalId = getNativeTerminalThread(harness.db, child.id)?.terminalSessionId;
      if (!terminalId) throw new Error("Missing child terminal");
      recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state: "working" });
      harness.deps.terminalSessions.handleDaemonTerminalMessage({ hostId: host.id, sessionId: session.id, message: { type: "terminal.output", terminalId, chunk: { seq: 1, dataBase64: Buffer.from("Old output\r\n1\r\n2\r\n3\r\n4\r\n5\r\nNeed target selection\r\n").toString("base64") } } });
      setNextSeq(2);
      await harness.deps.terminalSessions.readTerminalScreen({ terminalId, query: {} });
      vi.useFakeTimers();
      recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state: "idle" });
      await vi.advanceTimersByTimeAsync(2_100);
      const notices = listNativeParentNotices(harness.db, parent.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).toContain("1\n2\n3\n4\n5\nNeed target selection");
      expect(notices[0]?.text).not.toContain("Old output");
    });
  });

  it("notifies exactly once when an active native terminal exits", async () => {
    await withTestHarness(async (harness) => {
      const { parent, child, host, session } = await nativeChildFixture(harness, "auto");
      const terminalId = getNativeTerminalThread(harness.db, child.id)?.terminalSessionId;
      if (!terminalId) throw new Error("Missing child terminal");
      vi.spyOn(harness.deps.terminalSessions, "readTerminalScreen").mockResolvedValue({ rows: ["ALPHA", "BRAVO", "CHARLIE", "", "Resume this session with:", "agent --resume id"], cursor: { row: 4, col: 0 }, cols: 120, gridRows: 36, truncated: false, complete: true });
      vi.useFakeTimers();
      recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state: "working" });
      const exit = () => harness.deps.terminalSessions.handleDaemonTerminalMessage({ hostId: host.id, sessionId: session.id, message: { type: "terminal.exited", terminalId, exitCode: 0, closeReason: "process-exit" } });
      exit();
      await vi.advanceTimersByTimeAsync(3_100);
      expect(listNativeParentNotices(harness.db, parent.id)).toHaveLength(1);
      expect(listNativeParentNotices(harness.db, parent.id)[0]?.text).toContain("ALPHA\nBRAVO\nCHARLIE");
      expect(listNativeParentNotices(harness.db, parent.id)[0]?.text).not.toContain("Resume");
      exit();
      await vi.advanceTimersByTimeAsync(3_100);
      expect(listNativeParentNotices(harness.db, parent.id)).toHaveLength(1);
      expect(getThread(harness.db, child.id)?.status).toBe("idle");
    });
  });

  it.each(["auto", "off", "stuck"] as const)("respects %s and reports each completed native turn once", async (policy) => {
    await withTestHarness(async (harness) => {
      const { parent, child } = await nativeChildFixture(harness, policy);
      vi.useFakeTimers();
      const report = (state: "working" | "idle") => recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state });
      report("idle");
      await vi.advanceTimersByTimeAsync(2_100);
      expect(listNativeParentNotices(harness.db, parent.id)).toHaveLength(0);
      report("working");
      report("working");
      expect(getThread(harness.db, child.id)?.status).toBe("active");
      report("idle");
      await vi.advanceTimersByTimeAsync(2_100);
      const notices = listNativeParentNotices(harness.db, parent.id);
      expect(notices).toHaveLength(policy === "auto" ? 1 : 0);
      if (policy === "auto") expect(notices[0]?.text).toContain("Native worker turn ended.");
      report("idle");
      await vi.advanceTimersByTimeAsync(31_000);
      report("idle");
      await vi.advanceTimersByTimeAsync(2_100);
      expect(listNativeParentNotices(harness.db, parent.id)).toHaveLength(policy === "auto" ? 1 : 0);
    });
  });

  it.each(["auto", "stuck", "off"] as const)("preserves native question attention notifications for %s", async (policy) => {
    await withTestHarness(async (harness) => {
      const { parent, child } = await nativeChildFixture(harness, policy);
      vi.useFakeTimers();
      recordNativeTerminalActivity(harness.deps, { threadId: child.id, confirms: true, state: "waiting", questions: [{ id: "decision", prompt: "Which target should I use?" }] });
      await vi.advanceTimersByTimeAsync(2_100);
      const notices = listNativeParentNotices(harness.db, parent.id);
      expect(notices).toHaveLength(policy === "off" ? 0 : 1);
      if (policy !== "off") expect(notices[0]?.text).toContain("Which target should I use?");
    });
  });
});
import {
  buildChildThreadNeedsAttentionInput,
  buildChildThreadTurnStatusBatchInput,
  type ChildThreadNotificationSource,
  type ChildThreadTurnNotificationBatchItem,
} from "../../../src/services/threads/child-thread-notifications.js";

interface TestThreadArgs {
  id: string;
  title: string | null;
}

function testThread(args: TestThreadArgs): ChildThreadNotificationSource {
  return {
    id: args.id,
    projectId: "proj_alpha",
    title: args.title,
  };
}

function renderBatchMessage(args: {
  items: ChildThreadTurnNotificationBatchItem[];
}): string {
  const [input] = buildChildThreadTurnStatusBatchInput(args);
  if (!input || input.type !== "text") {
    throw new Error("Expected one text input");
  }
  return input.text;
}

describe("child thread notifications", () => {
  it("keeps final output for a single completed outcome", () => {
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child",
            title: "Fix checkout flow",
          }),
          terminalOutput: "Implemented the requested change.",
          turnStatus: "completed",
        },
      ],
    });

    expect(message).toContain(
      [
        "@thread:thr_child completed:",
        "",
        "Implemented the requested change.",
      ].join("\n"),
    );
    expect(message).not.toContain("Child thread updates:");
  });

  it("keeps a report of 12,000 characters whole", () => {
    const report = `${"x".repeat(11_991)} decision`;
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({ id: "thr_child", title: "Long report" }),
          terminalOutput: report,
          turnStatus: "completed",
        },
      ],
    });

    expect(report).toHaveLength(12_000);
    expect(message).toContain(`@thread:thr_child completed:\n\n${report}`);
    expect(message).not.toContain("output truncated");
  });

  it("cuts a longer report and says how much is left and how to read it", () => {
    const report = `${"x".repeat(15_000)} the decision is yours`;
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({ id: "thr_child", title: "Long report" }),
          terminalOutput: report,
          turnStatus: "completed",
        },
      ],
    });

    const marker =
      /\n\n\[\.\.\. output truncated: ([\d,]+) more characters\. The whole report: `bb thread output thr_child`, or `threads\.output` in the SDK \.\.\.\]/u;
    const match = marker.exec(message);
    if (match?.[1] === undefined) {
      throw new Error(
        `Expected a truncation marker in: ${message.slice(-300)}`,
      );
    }
    const excerptStart = message.indexOf("completed:\n\n") + 12;
    const kept = message.slice(excerptStart, match.index);
    const omitted = Number(match[1].replaceAll(",", ""));
    expect(kept).toBe(report.slice(0, kept.length));
    expect(kept.length + omitted).toBe(report.length);
    expect(match[1]).toBe(omitted.toLocaleString("en-US"));
    expect(kept.length + match[0].length).toBeLessThanOrEqual(12_000);
    expect(kept.length).toBeGreaterThan(11_800);
    expect(message).not.toContain("the decision is yours");
  });

  it("cuts long final output without splitting an emoji", () => {
    const leadsCutRightBeforeTheEmoji: number[] = [];
    for (let lead = 11_800; lead < 12_000; lead += 1) {
      const message = renderBatchMessage({
        items: [
          {
            activeWorkflowCount: 0,
            childThread: testThread({ id: "thr_child", title: "Long report" }),
            terminalOutput: `${"x".repeat(lead)}\u{1F600}${"y".repeat(500)}`,
            turnStatus: "completed",
          },
        ],
      });
      expect(message).not.toMatch(/[\uD800-\uDFFF]/u);
      if (message.includes(`${"x".repeat(lead)}\n\n[... output truncated`)) {
        leadsCutRightBeforeTheEmoji.push(lead);
      }
    }
    const [cutMovedBackOutOfTheEmoji, cutThatFellBeforeIt] =
      leadsCutRightBeforeTheEmoji;
    expect(leadsCutRightBeforeTheEmoji).toHaveLength(2);
    expect(cutThatFellBeforeIt).toBe((cutMovedBackOutOfTheEmoji ?? 0) + 1);
  });

  it("omits output for a single failed outcome", () => {
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child",
            title: "Patch deploy script",
          }),
          terminalOutput: "Deploy script failed on preflight.",
          turnStatus: "failed",
        },
      ],
    });

    expect(message).toContain(
      [
        "@thread:thr_child failed.",
        "",
        "Review the thread before deciding next steps.",
      ].join("\n"),
    );
    expect(message).not.toContain("Deploy script failed on preflight.");
  });

  it("omits terminal output for a single interrupted outcome", () => {
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child",
            title: "Fix checkout flow",
          }),
          terminalOutput: "Stopped after writing the checkout summary.",
          turnStatus: "interrupted",
        },
      ],
    });

    expect(message).toContain(
      [
        "@thread:thr_child was interrupted.",
        "",
        "Review the thread before deciding next steps.",
      ].join("\n"),
    );
    expect(message).not.toContain("Child thread updates:");
    expect(message).not.toContain(
      "Stopped after writing the checkout summary.",
    );
  });

  it("includes each completed child answer in a batch", () => {
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child_one",
            title: "Fix checkout flow",
          }),
          terminalOutput: "Checkout flow is fixed.",
          turnStatus: "completed",
        },
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child_two",
            title: "Patch deploy script",
          }),
          terminalOutput: "Deploy script failed on preflight.",
          turnStatus: "failed",
        },
      ],
    });

    expect(message).toContain(
      [
        "[bb system]",
        "",
        "Child thread updates:",
        "",
        "- @thread:thr_child_one completed.",
        "Checkout flow is fixed.",
        "- @thread:thr_child_two failed.",
      ].join("\n"),
    );
    expect(message).toContain("Checkout flow is fixed.");
    expect(message).not.toContain("Deploy script failed on preflight.");
  });

  it("builds mention ranges for batched outcome thread references", () => {
    const input = buildChildThreadTurnStatusBatchInput({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child_one",
            title: "Fix checkout flow",
          }),
          terminalOutput: "Checkout flow is fixed.",
          turnStatus: "completed",
        },
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child_two",
            title: null,
          }),
          terminalOutput: "Deploy script failed.",
          turnStatus: "failed",
        },
      ],
    });

    expect(input).toHaveLength(1);
    const [textInput] = input;
    if (!textInput || textInput.type !== "text") {
      throw new Error("Expected one text input");
    }
    expect(textInput).toEqual({
      type: "text",
      text: expect.stringContaining("@thread:thr_child_one"),
      mentions: [
        {
          start: expect.any(Number),
          end: expect.any(Number),
          resource: {
            kind: "thread",
            label: "Fix checkout flow",
            projectId: "proj_alpha",
            threadId: "thr_child_one",
          },
        },
        {
          start: expect.any(Number),
          end: expect.any(Number),
          resource: {
            kind: "thread",
            label: "thr_child_two",
            projectId: "proj_alpha",
            threadId: "thr_child_two",
          },
        },
      ],
    });
    expect(textInput.text).toContain("@thread:thr_child_two");
    expect(textInput.text).toContain("Child thread updates:");
    expect(
      textInput.mentions.map((mention) =>
        textInput.text.slice(mention.start, mention.end),
      ),
    ).toEqual(["@thread:thr_child_one", "@thread:thr_child_two"]);
  });

  it("does not render raw title suffixes next to rich thread mentions", () => {
    const nestedToken = "@thread:thr_child_two";
    const input = buildChildThreadTurnStatusBatchInput({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child_one",
            title: `Title mentions ${nestedToken}`,
          }),
          terminalOutput: "Checkout flow is fixed.",
          turnStatus: "completed",
        },
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child_two",
            title: "Second thread",
          }),
          terminalOutput: "Deploy script failed.",
          turnStatus: "failed",
        },
      ],
    });

    expect(input).toHaveLength(1);
    const [textInput] = input;
    if (!textInput || textInput.type !== "text") {
      throw new Error("Expected one text input");
    }

    const secondLineTokenStart = textInput.text.lastIndexOf(nestedToken);
    expect(textInput.text).not.toContain("Title mentions");
    expect(textInput.mentions.map((mention) => mention.start)).toEqual([
      textInput.text.indexOf("@thread:thr_child_one"),
      secondLineTokenStart,
    ]);
    expect(
      textInput.mentions.map((mention) =>
        textInput.text.slice(mention.start, mention.end),
      ),
    ).toEqual(["@thread:thr_child_one", nestedToken]);
  });

  it("renders a final output fallback for a completed child without output", () => {
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child",
            title: "Patch deploy script",
          }),
          terminalOutput: null,
          turnStatus: "completed",
        },
      ],
    });

    expect(message).toContain(
      [
        "@thread:thr_child completed:",
        "",
        "No final output was recorded.",
      ].join("\n"),
    );
  });

  it("flags a still-running workflow on a single completed outcome", () => {
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 1,
          childThread: testThread({
            id: "thr_child",
            title: "Rebalance archetypes",
          }),
          terminalOutput: "Kicked off the balance pass.",
          turnStatus: "completed",
        },
      ],
    });

    expect(message).toContain(
      [
        "@thread:thr_child completed, with 1 workflow still running:",
        "",
        "Kicked off the balance pass.",
        "",
        "A workflow it started is still running, so this output is not its final result. The thread will report again when the workflow finishes.",
      ].join("\n"),
    );
  });

  it("pluralizes and flags still-running workflows across batched outcomes", () => {
    const message = renderBatchMessage({
      items: [
        {
          activeWorkflowCount: 2,
          childThread: testThread({
            id: "thr_child_one",
            title: "Rebalance archetypes",
          }),
          terminalOutput: "Kicked off two workflows.",
          turnStatus: "completed",
        },
        {
          activeWorkflowCount: 0,
          childThread: testThread({
            id: "thr_child_two",
            title: "Patch deploy script",
          }),
          terminalOutput: "Deploy script failed on preflight.",
          turnStatus: "failed",
        },
      ],
    });

    expect(message).toContain(
      [
        "Child thread updates:",
        "",
        "- @thread:thr_child_one completed, with 2 workflows still running.",
        "Kicked off two workflows.",
        "- @thread:thr_child_two failed.",
        "",
        "Threads with a workflow still running have not finished; they will report again when their workflow does.",
      ].join("\n"),
    );
  });

  it("builds mention ranges for needs-attention thread references", () => {
    const input = buildChildThreadNeedsAttentionInput({
      blockerSummary: null,
      childThread: testThread({
        id: "thr_child",
        title: "Backend cleanup",
      }),
    });

    expect(input).toHaveLength(1);
    const [textInput] = input;
    if (!textInput || textInput.type !== "text") {
      throw new Error("Expected one text input");
    }
    const threadMention = "@thread:thr_child";
    const mentionStart = textInput.text.indexOf(threadMention);
    expect(textInput.mentions).toEqual([
      {
        start: mentionStart,
        end: mentionStart + threadMention.length,
        resource: {
          kind: "thread",
          label: "Backend cleanup",
          projectId: "proj_alpha",
          threadId: "thr_child",
        },
      },
    ]);
    expect(textInput.text).toContain(
      "Review the blocker. If you can resolve it from existing context, reply to the thread with guidance.",
    );
  });

  it("renders needs-attention blocker summaries when provided", () => {
    const input = buildChildThreadNeedsAttentionInput({
      blockerSummary: ["Blocked on command approval:", "git push"].join("\n"),
      childThread: testThread({
        id: "thr_child",
        title: "Backend cleanup",
      }),
    });

    const [textInput] = input;
    if (!textInput || textInput.type !== "text") {
      throw new Error("Expected one text input");
    }

    expect(textInput.text).toContain(
      ["Blocked on command approval:", "git push"].join("\n"),
    );
    expect(textInput.text).not.toContain(
      "It is blocked on a pending interaction.",
    );
  });
});

describe("completion screen fallback", () => {
  const screen = readFileSync(
    new URL("../../fixtures/screen-C1-t2-204006.txt", import.meta.url),
    "utf8",
  );
  it("keeps P19 answer lines above the input footer", () => {
    const text = nativeCompletionScreenExcerpt(screen.split("\n"));
    expect(text).toContain("ALPHA-373-203906");
    expect(text).toContain("BRAVO-373-203906");
    expect(text).toContain("CHARLIE-373-203906");
    expect(text).not.toMatch(/53k|─|Sonnet|permissions|Sautéed/u);
  });
  it("rejects a footer-only screen", () => {
    expect(
      nativeCompletionScreenExcerpt(
        screen.slice(screen.indexOf("✻ Sautéed")).split("\n"),
      ),
    ).toBeNull();
  });
  it("prefers the answer over the exit resume hint", () => {
    expect(
      nativeCompletionScreenExcerpt([
        "❯ user prompt",
        "",
        "ALPHA",
        "BRAVO",
        "CHARLIE",
        "",
        "Resume this session with:", "agent --resume id",
      ]),
    ).toBe("ALPHA\nBRAVO\nCHARLIE");
  });
  it.each([false, true])("accepts the older CLI report without reply and uses the screen fallback (footer only: %s)", async (footerOnly) => {
    await withTestHarness(async (harness) => {
      const { parent, child } = await nativeChildFixture(harness, "auto");
      vi.spyOn(
        harness.deps.terminalSessions,
        "readTerminalScreen",
      ).mockResolvedValue({
        rows: (footerOnly ? screen.slice(screen.indexOf("✻ Sautéed")) : screen).split("\n"),
        cursor: { row: 40, col: 0 },
        cols: 120,
        gridRows: 48,
        truncated: false,
        complete: true,
      });
      vi.useFakeTimers();
      for (const state of ["working", "idle"]) {
        const report = reportNativeTerminalActivityRequestSchema.parse({
          state,
        });
        expect(report).not.toHaveProperty("lastAssistantText");
        recordNativeTerminalActivity(harness.deps, {
          ...report,
          confirms: true,
          threadId: child.id,
        });
      }
      await vi.advanceTimersByTimeAsync(2100);
      expect(listNativeParentNotices(harness.db, parent.id)[0]?.text).toContain(
        footerOnly ? "Native worker turn ended." : "CHARLIE-373-203906",
      );
    });
  });
  it("prefers and caps the transcript reply before reading a screen", async () => {
    await withTestHarness(async (harness) => {
      const { parent, child } = await nativeChildFixture(harness, "auto");
      const read = vi.spyOn(
        harness.deps.terminalSessions,
        "readTerminalScreen",
      );
      vi.useFakeTimers();
      recordNativeTerminalActivity(harness.deps, {
        confirms: true,
        state: "working",
        threadId: child.id,
      });
      recordNativeTerminalActivity(harness.deps, {
        confirms: true,
        state: "idle",
        threadId: child.id,
        lastAssistantText: [
          "discard",
          "ALPHA",
          "BRAVO",
          "CHARLIE",
          "four",
          "five",
          "z".repeat(300),
        ].join("\n"),
      });
      await vi.advanceTimersByTimeAsync(2100);
      const text = listNativeParentNotices(harness.db, parent.id)[0]?.text;
      expect(text).toContain("ALPHA\nBRAVO\nCHARLIE");
      expect(text).not.toContain("discard");
      expect(text).not.toContain("z".repeat(241));
      expect(read).not.toHaveBeenCalled();
      read.mockResolvedValue({ rows: [], cursor: { row: 0, col: 0 }, cols: 120, gridRows: 36, truncated: false, complete: true });
      applyLoggedThreadLifecycleEvent(harness.deps, {
        threadId: child.id,
        event: { type: "run.started" },
      });
      recordNativeTerminalActivity(harness.deps, {
        confirms: true,
        state: "working",
        threadId: child.id,
      });
      recordNativeTerminalActivity(harness.deps, {
        confirms: true,
        state: "idle",
        threadId: child.id,
      });
      await vi.advanceTimersByTimeAsync(2100);
      const next = listNativeParentNotices(harness.db, parent.id).at(-1)?.text;
      expect(next).toContain("Native worker turn ended.");
      expect(next).not.toContain("ALPHA");
    });
  });
});

it("includes the text of both completed children in a batch", () => {
  const message = renderBatchMessage({ items: [
    { activeWorkflowCount: 0, childThread: testThread({ id: "thr_alpha", title: "Alpha child" }), terminalOutput: "ALPHA child one", turnStatus: "completed" },
    { activeWorkflowCount: 0, childThread: testThread({ id: "thr_bravo", title: "Bravo child" }), terminalOutput: "BRAVO child two", turnStatus: "completed" },
  ] });
  expect(message).toContain("ALPHA child one");
  expect(message).toContain("BRAVO child two");
});
