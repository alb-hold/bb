import type { ThreadListEntry } from "@bb/domain";

import { describe, expect, it } from "vitest";

import { toPluginSidebarThread } from "./plugin-sidebar-threads";

import { makeThreadListEntry } from "@bb/test-helpers/domain-fixtures";

import {
  resolveThreadListIndicator,
  threadListIndicatorStateForThread,
} from "@bb/client-core";


function makeThread(overrides: Partial<ThreadListEntry> = {}): ThreadListEntry {
  const entry = makeThreadListEntry({
    id: "thr_1",
    projectId: "proj_1",
    title: "A thread",
    titleFallback: "A thread",
    lastReadAt: 10,
    latestAttentionAt: 5,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  });
  return {
    ...entry,
    listIndicator: resolveThreadListIndicator(
      threadListIndicatorStateForThread(entry, false),
    ),
  };
}


describe("toPluginSidebarThread", () => {
  it("preserves the woke indicator for an idle automation entry", () => {
    const entry = makeThread({
      status: "idle",
      runtime: { displayStatus: "idle", failure: null },
    });

    const mapped = toPluginSidebarThread({ ...entry, listIndicator: "woke" });

    expect(mapped.indicator).toBe("woke");
    expect(mapped.indicatorLabel).toBe("Woke");
  });

  it.each([true, false])(
    "preserves native terminal mode without live activity (%s)",
    (nativeTerminal) => {
      const mapped = toPluginSidebarThread(makeThread({ nativeTerminal }));
      expect(mapped.experimental_nativeTerminal).toBe(nativeTerminal);
      expect(mapped.experimental_nativeActivity).toBeUndefined();
    },
  );

  it("exposes child completion activity independently of unread attention", () => {
    const mapped = toPluginSidebarThread(
      makeThread({
        parentThreadId: "parent",
        latestAttentionAt: 5,
        lastReadAt: 10,
        statusChangedAt: 20,
        updatedAt: 30,
      }),
    );
    expect(mapped.experimental_statusChangedAt).toBe(20);
    expect(mapped.isUnread).toBe(false);
    expect(mapped.indicator).toBe("none");
  });

  it("exposes the environments a thread without its own works in", () => {
    const mapped = toPluginSidebarThread(
      makeThread({
        environmentId: null,
        workEnvironmentIds: ["env_made", "env_attached"],
      }),
    );
    expect(mapped.environment).toBeNull();
    expect(mapped.experimental_workEnvironmentIds).toEqual([
      "env_made",
      "env_attached",
    ]);
  });

  it("resolves the display title through the same rules bb's row uses", () => {
    expect(toPluginSidebarThread(makeThread()).displayTitle).toBe("A thread");
    expect(
      toPluginSidebarThread(
        makeThread({ title: null, titleFallback: "Fallback" }),
      ).displayTitle,
    ).toBe("Fallback");
    expect(
      toPluginSidebarThread(
        makeThread({ id: "thr_abcdefghij", title: null, titleFallback: null }),
      ).displayTitle,
    ).toBe("Thread thr_abcd");

    const resources = {
      sectionNamesById: new Map([["sec_slop", "Slop Cop"]]),
      projectNamesById: new Map([["proj_1", "bb"]]),
      threadById: new Map(),
    };
    expect(
      toPluginSidebarThread(
        makeThread({ title: "Review @section:sec_slop in @project:proj_1" }),
        new Map(),
        resources,
      ).displayTitle,
    ).toBe("Review Slop Cop in bb");
  });

  it("maps activity counts onto the plugin-facing names and keeps the retired goals count at 0", () => {
    const mapped = toPluginSidebarThread(
      makeThread({
        activity: {
          activeGoalCount: 0,
          activeWorkflowCount: 2,
          activeBackgroundAgentCount: 3,
          activeBackgroundCommandCount: 4,
          activePlanModeCount: 5,
        },
      }),
    );
    expect(mapped.activity).toEqual({
      workflows: 2,
      backgroundAgents: 3,
      backgroundCommands: 4,
      planMode: 5,
      goals: 0,
    });
  });

  it("resolves the indicator with the host's precedence", () => {
    expect(
      toPluginSidebarThread(
        makeThread({
          hasPendingInteraction: true,
          runtime: {
            displayStatus: "active",
            failure: null,
          },
        }),
      ).indicator,
    ).toBe("needs-input");

    expect(
      toPluginSidebarThread(
        makeThread({
          runtime: {
            displayStatus: "active",
            failure: null,
          },
        }),
      ).indicator,
    ).toBe("working");

    expect(
      toPluginSidebarThread(
        makeThread({
          activity: {
            activeWorkflowCount: 1,
            activeBackgroundAgentCount: 0,
            activeBackgroundCommandCount: 0,
            activePlanModeCount: 0,
            activeGoalCount: 0,
          },
        }),
      ).indicator,
    ).toBe("working");
  });

  it("carries the host's accessible label, and null for none", () => {
    expect(
      toPluginSidebarThread(makeThread({ hasPendingInteraction: true }))
        .indicatorLabel,
    ).toBe("Needs input");
    const idle = toPluginSidebarThread(makeThread());
    expect(idle.indicator).toBe("none");
    expect(idle.indicatorLabel).toBeNull();
  });

  it("reports an unread failure as a completed unread turn", () => {
    const mapped = toPluginSidebarThread(
      makeThread({ status: "error", lastReadAt: 1, latestAttentionAt: 9 }),
    );
    expect(mapped.indicator).toBe("done-unread");
    expect(mapped.isUnread).toBe(true);
  });


  it("reports unread child threads as unread", () => {
    const mapped = toPluginSidebarThread(
      makeThread({
        parentThreadId: "thr_parent",
        lastReadAt: 1,
        latestAttentionAt: 9,
      }),
    );
    expect(mapped.isUnread).toBe(true);
    expect(mapped.indicator).toBe("none");
  });

  it("treats a never-read thread as unread", () => {
    expect(
      toPluginSidebarThread(makeThread({ lastReadAt: null })).isUnread,
    ).toBe(true);
  });

  it("maps pin, archive, and environment fields", () => {
    const mapped = toPluginSidebarThread(
      makeThread({
        pinnedAt: 12,
        pinSortKey: "a0",
        archivedAt: 13,
        environmentId: "env_1",
        environmentName: "Worktree",
        environmentBranchName: "bb/feature",
        environmentPath: "/repos/bb/.worktrees/feature",
        environmentIsWorktree: true,
        environmentProviderId: "git-worktree",
        environmentWorkspaceDisplayKind: "managed-worktree",
        queuedWork: "none",
      }),
    );
    expect(mapped.isPinned).toBe(true);
    expect(mapped.pinnedAt).toBe(12);
    expect(mapped.pinSortKey).toBe("a0");
    expect(mapped.isArchived).toBe(true);
    expect(mapped.archivedAt).toBe(13);
    expect(mapped.href).toBe("/projects/proj_1/threads/thr_1");
    expect(mapped.environment).toEqual({
      id: "env_1",
      name: "Worktree",
      branchName: "bb/feature",
      path: "/repos/bb/.worktrees/feature",
      isWorktree: true,
      providerId: "git-worktree",
      workspaceDisplayKind: "managed-worktree",
    });
  });

  it("carries status, runtime status, and lineage the list sorts and groups by", () => {
    const mapped = toPluginSidebarThread(
      makeThread({
        status: "active",
        runtime: {
          displayStatus: "waiting-for-host",
          failure: null,
        },
        lifecycleOwnerThreadId: "thr_owner",
        sourceThreadId: "thr_source",
        originKind: "fork",
      }),
    );
    expect(mapped.status).toBe("active");
    expect(mapped.runtimeStatus).toBe("waiting-for-host");
    expect(mapped.lifecycleOwnerThreadId).toBe("thr_owner");
    expect(mapped.sourceThreadId).toBe("thr_source");
  });

  it("exposes hidden threads with a flag instead of dropping them", () => {
    expect(toPluginSidebarThread(makeThread()).isHidden).toBe(false);
    expect(
      toPluginSidebarThread(makeThread({ visibility: "hidden" })).isHidden,
    ).toBe(true);
  });
  it("reports queued work as its own indicators", () => {
    const failed = toPluginSidebarThread(
      makeThread({ queuedWork: "failed", queuedFailedCount: 3 }),
    );
    expect(failed.queuedWork).toBe("failed");
    expect(failed.experimental_queuedFailedCount).toBe(3);
    expect(failed.indicator).toBe("queued-failed");
    expect(failed.indicatorLabel).toBe("3 queued messages not delivered");

    const waiting = toPluginSidebarThread(
      makeThread({ queuedWork: "waiting" }),
    );
    expect(waiting.queuedWork).toBe("waiting");
    expect(waiting.indicator).toBe("queued-waiting");

    const unreadAndFailed = toPluginSidebarThread(
      makeThread({ queuedWork: "failed", lastReadAt: 1, latestAttentionAt: 9 }),
    );
    expect(unreadAndFailed.indicator).toBe("done-unread");
  });

  it("reports no environment when the thread has none", () => {
    expect(toPluginSidebarThread(makeThread()).environment).toBeNull();
  });

  it("carries the provider so a row can draw an agent glyph", () => {
    expect(toPluginSidebarThread(makeThread()).providerId).toBe("codex");
  });

  it("resolves the machine name for the thread's host", () => {
    const mapped = toPluginSidebarThread(
      makeThread({ environmentHostId: "host_1" }),
      new Map([
        ["host_1", { name: "Sawyer's MacBook", icon: "machine:laptop" }],
      ]),
    );
    expect(mapped.host).toEqual({
      id: "host_1",
      name: "Sawyer's MacBook",
      experimental_icon: "machine:laptop",
    });
  });
  it("falls back to the host id when the machine is unknown", () => {
    const mapped = toPluginSidebarThread(
      makeThread({ environmentHostId: "host_gone" }),
      new Map(),
    );
    expect(mapped.host).toEqual({
      id: "host_gone",
      name: "host_gone",
      experimental_icon: "machine:unknown",
    });
  });

  it("reports no host when the thread has none", () => {
    expect(toPluginSidebarThread(makeThread()).host).toBeNull();
  });
});


it.each([null, 100])(
  "presents a clean exit without a red error (archivedAt %s)",
  (archivedAt) => {
    const entry = makeThread({
      status: "error",
      archivedAt,
      runtime: {
        displayStatus: "error",
        failure: null,
        nativeSessionExit: "clean",
      },
      lastReadAt: 0,
    });
    const mapped = toPluginSidebarThread(entry);
    expect(mapped.status).toBe("idle");
    expect(mapped.runtimeStatus).toBe("idle");
    expect(mapped.indicator).not.toBe("unread-error");
    const failed = toPluginSidebarThread(
      makeThread({
        status: "error",
        archivedAt,
        runtime: { displayStatus: "error", failure: null },
      }),
    );
    expect(failed.status).toBe("error");
  },
);
