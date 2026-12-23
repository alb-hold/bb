// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginSidebarThreadIndicator } from "@get-bb/plugin-sdk";
import { resolveThreadListIndicator } from "@bb/client-core";
import {
  SIDEBAR_SUCCESS_STATUS_COLOR_CLASS,
  SIDEBAR_WORKING_STATUS_COLOR_CLASS,
} from "@bb/shared-ui/sidebar-row-classes";
import { ThreadStatusGlyph } from "./ThreadStatusGlyph";
import {
  getPromptDraftAccessor,
  usePromptDraftHasInput,
} from "@/hooks/usePromptDraftStorage";

function ThreadDraftStatus({
  projectId,
  threadId,
  kind,
}: {
  projectId: string;
  threadId: string;
  kind: "working" | "needs-input" | "idle";
}) {
  const hasUnsubmittedDraft = usePromptDraftHasInput({
    kind: "thread",
    projectId,
    threadId,
  });
  const indicator = resolveThreadListIndicator({
    hasPendingInteraction: kind === "needs-input",
    hasUnsubmittedDraft,
    hasUnreadError: false,
    hasUnreadSuccess: false,
    isActivityUnreported: false,
    isAutomationWoken: false,
    isBackgroundAgentActive: kind === "working",
    isBackgroundCommandActive: false,
    isGoalActive: false,
    queuedWork: "none",
    isPlanModeActive: false,
    isRuntimeActive: false,
    isWorkflowActive: false,
    queuedFailedCount: 0,
  });
  return <ThreadStatusGlyph indicator={indicator} />;
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("ThreadStatusGlyph", () => {
  it.each(["default", "compact"] as const)(
    "distinguishes input from errors at %s size",
    (size) => {
      const { rerender } = render(
        <ThreadStatusGlyph indicator="needs-input" size={size} />,
      );
      expect(
        screen
          .getByLabelText("Needs input")
          .classList.contains("text-destructive-text"),
      ).toBe(true);
      expect(
        screen.getByLabelText("Needs input").classList.contains("text-destructive"),
      ).toBe(false);
      rerender(<ThreadStatusGlyph indicator="unread-error" size={size} />);
      expect(
        screen
          .getByLabelText("Unread thread failed")
          .classList.contains("text-destructive"),
      ).toBe(true);
      expect(
        screen
          .getByLabelText("Unread thread failed")
          .classList.contains("text-destructive-text"),
      ).toBe(false);
    },
  );
  it.each([
    ["working thread", "working", "Working", "Loading"],
    [
      "thread needing an answer",
      "needs-input",
      "Needs input",
      "CircleQuestion",
    ],
  ] as const)(
    "shows the %s status ahead of a saved draft",
    (name, expectedIndicator, label, icon) => {
      const scope = {
        kind: "thread" as const,
        projectId: "proj",
        threadId: name,
      };
      getPromptDraftAccessor(scope).setDraft({
        text: "saved draft",
        mentions: [],
        attachments: [],
      });
      render(
        <ThreadDraftStatus
          projectId={scope.projectId}
          threadId={scope.threadId}
          kind={expectedIndicator === "working" ? "working" : "needs-input"}
        />,
      );
      expect(screen.getByLabelText(label).getAttribute("data-icon")).toBe(icon);
    },
  );

  it("removes the pencil after the composer is emptied", () => {
    const scope = {
      kind: "thread" as const,
      projectId: "proj",
      threadId: "empty",
    };
    const draft = getPromptDraftAccessor(scope);
    draft.setDraft({ text: "saved draft", mentions: [], attachments: [] });
    const { container } = render(
      <ThreadDraftStatus
        projectId={scope.projectId}
        threadId={scope.threadId}
        kind="idle"
      />,
    );
    expect(container.querySelector('[data-icon="Edit"]')).not.toBeNull();

    act(() => draft.clear());

    expect(container.querySelector('[data-icon="Edit"]')).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it.each([
    ["unread-error", "Unread thread failed", "CircleX"],
    ["activity-unreported", "Activity not reported", "Minus"],
    ["waiting-for-input", "Thread needs user input", "CircleQuestion"],
    ["queued-waiting", "Thread has a message waiting to send", "Clock"],
    ["working-draft", "Thread working with unsubmitted draft", "Loading"],
    ["workflow", "Workflow running", "Workflow"],
    ["background-agent", "Background agent running", "UserRoundPlus"],
    ["background-command", "Background command running", "Terminal"],
    ["plan-mode", "Plan mode active", "ListTodo"],
    ["runtime", "Thread working", "Loading"],
    ["draft", "Thread has unsubmitted draft", "Edit"],
  ] satisfies [PluginSidebarThreadIndicator, string, string][])(
    "draws %s as a labelled %s glyph",
    (indicator, label, icon) => {
      render(<ThreadStatusGlyph indicator={indicator} />);

      expect(screen.getByLabelText(label).getAttribute("data-icon")).toBe(icon);
    },
  );

  it("draws undelivered queued messages as a warning with a count, distinct from a thread error", () => {
    const { rerender } = render(
      <ThreadStatusGlyph
        indicator="queued-failed"
        experimental_queuedFailedCount={4}
      />,
    );
    const queued = screen.getByLabelText("4 queued messages not delivered");
    expect(queued.getAttribute("data-icon")).toBe("Mail");
    expect(Array.from(queued.classList)).toContain("text-warning");
    expect(Array.from(queued.classList)).not.toContain("text-destructive");

    rerender(
      <ThreadStatusGlyph
        indicator="queued-failed"
        experimental_queuedFailedCount={1}
      />,
    );
    expect(
      screen.getByLabelText("1 queued message not delivered"),
    ).toBeTruthy();

    rerender(<ThreadStatusGlyph indicator="unread-error" />);
    const failed = screen.getByLabelText("Unread thread failed");
    expect(failed.getAttribute("data-icon")).toBe("CircleX");
    expect(Array.from(failed.classList)).toContain("text-destructive");
  });

  it("shimmers named work and spins the runtime glyph unless motion is reduced", () => {
    const { rerender } = render(<ThreadStatusGlyph indicator="workflow" />);
    const workflow = screen.getByLabelText("Workflow running").closest("[data-motion]");
    expect(workflow?.getAttribute("data-motion")).toBe("shine");
    expect(Array.from(workflow?.classList ?? [])).toContain("bb-motion-shine");
    expect(Array.from(workflow?.classList ?? [])).toContain(
      SIDEBAR_WORKING_STATUS_COLOR_CLASS,
    );

    rerender(<ThreadStatusGlyph indicator="runtime" />);
    const runtime = screen.getByLabelText("Thread working").closest("[data-motion]");
    expect(runtime?.getAttribute("data-motion")).toBe("spin");
    expect(Array.from(runtime?.classList ?? [])).toContain("bb-motion-spin");
  });

  it("draws unread success as a dot and nothing for none", () => {
    const { container, rerender } = render(
      <ThreadStatusGlyph indicator="unread-success" />,
    );
    expect(screen.getByLabelText("Unread thread succeeded").tagName).toBe(
      "SPAN",
    );

    rerender(<ThreadStatusGlyph indicator="none" />);
    expect(container.firstChild).toBeNull();
  });

  it("hides the idle draft glyph from assistive technology on request", () => {
    const { container } = render(
      <ThreadStatusGlyph indicator="draft" hideIdleDraftLabel />,
    );

    const draft = container.querySelector('[data-icon="Edit"]');
    expect(draft?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByLabelText("Thread has unsubmitted draft")).toBeNull();
  });

  it.each([
    ["needs-input", "Needs input", "CircleQuestion", "text-destructive-text"],
    ["working", "Working", "Loading", SIDEBAR_WORKING_STATUS_COLOR_CLASS],
    ["done-unread", "Done", "Check", SIDEBAR_SUCCESS_STATUS_COLOR_CLASS],
  ] satisfies [PluginSidebarThreadIndicator, string, string, string][])(
    "draws the %s status as a labelled %s glyph in its color",
    (indicator, label, icon, colorClass) => {
      render(<ThreadStatusGlyph indicator={indicator} />);

      const glyph = screen.getByLabelText(label);
      expect(glyph.getAttribute("data-icon")).toBe(icon);
      const target =
        indicator === "working" ? glyph.closest("[data-motion]") : glyph;
      expect(Array.from(target?.classList ?? [])).toContain(colorClass);
    },
  );

  it("draws the woke status as a labelled warning glyph", () => {
    render(<ThreadStatusGlyph indicator="woke" />);

    expect(Array.from(screen.getByLabelText("Woke").classList)).toContain(
      "text-warning",
    );
  });

  it("spins the working glyph unless motion is reduced", () => {
    render(<ThreadStatusGlyph indicator="working" />);

    const working = screen.getByLabelText("Working").closest("[data-motion]");
    expect(working?.getAttribute("data-motion")).toBe("spin");
    expect(Array.from(working?.classList ?? [])).toContain("bb-motion-spin");
  });

  it("hides a status glyph from assistive technology when the row labels it", () => {
    const { container } = render(
      <ThreadStatusGlyph indicator="working" hideAccessibleLabel />,
    );

    const working = container.querySelector('[data-icon="Loading"]');
    expect(working?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByLabelText("Working")).toBeNull();
  });

  it.each([
    ["needs-input", "Needs input", false],
    ["done-unread", "Improving", true],
    ["woke", "Improving", true],
  ] satisfies [PluginSidebarThreadIndicator, string, boolean][])(
    "resolves a row status against the %s status",
    (indicator, label, rowStatusShown) => {
      render(
        <ThreadStatusGlyph
          indicator={indicator}
          rowStatus={{ icon: "AiContentGenerator01", label: "Improving" }}
        />,
      );

      expect(screen.getByLabelText(label)).not.toBeNull();
      expect(screen.queryByLabelText("Improving") !== null).toBe(
        rowStatusShown,
      );
    },
  );

  it("draws the archive glyph for archived threads", () => {
    render(<ThreadStatusGlyph indicator="runtime" archived />);

    expect(
      screen.getByLabelText("Archived thread").getAttribute("data-icon"),
    ).toBe("Archive");
  });

  it.each([
    ["running", "bb-motion-shine"],
    ["success", SIDEBAR_SUCCESS_STATUS_COLOR_CLASS],
    ["error", "text-destructive"],
  ] as const)("draws a %s row status with its tone", (tone, className) => {
    render(
      <ThreadStatusGlyph
        indicator="draft"
        rowStatus={{ icon: "AiContentGenerator01", label: "Improving", tone }}
      />,
    );

    const status = screen.getByLabelText("Improving");
    expect(status.getAttribute("data-icon")).toBe("AiContentGenerator01");
    const target =
      tone === "running" ? status.closest("[data-motion]") : status;
    expect(Array.from(target?.classList ?? [])).toContain(className);
    expect(screen.queryByLabelText("Thread has unsubmitted draft")).toBeNull();
  });

  it.each([
    ["runtime", "Thread working"],
    ["unread-error", "Unread thread failed"],
    ["waiting-for-input", "Thread needs user input"],
  ] satisfies [PluginSidebarThreadIndicator, string][])(
    "keeps %s ahead of a row status",
    (indicator, label) => {
      render(
        <ThreadStatusGlyph
          indicator={indicator}
          rowStatus={{ icon: "AiContentGenerator01", label: "Improving" }}
        />,
      );

      expect(screen.getByLabelText(label)).not.toBeNull();
      expect(screen.queryByLabelText("Improving")).toBeNull();
    },
  );
});

it("shows a bell and an honest label ahead of plugin status", async () => {
  render(
    <ThreadStatusGlyph
      indicator="check-terminal"
      rowStatus={{ label: "Done", icon: "Check", tone: "success" }}
    />,
  );
  await waitFor(() =>
    expect(
      screen.getByLabelText("Check terminal").getAttribute("data-icon"),
    ).toBe("BellDot"),
  );
  expect(screen.queryByLabelText("Needs input")).toBeNull();
});

it("explains the completed unread check on hover", () => {
  render(<ThreadStatusGlyph indicator="done-unread" />);
  expect(screen.getByLabelText("Done").parentElement?.getAttribute("title")).toBe("Done");
});
