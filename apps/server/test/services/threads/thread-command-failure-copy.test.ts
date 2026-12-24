import { describe, expect, it } from "vitest";
import {
  createEnvironment,
  createProject,
  createThread,
  getOwnerUserId,
  listEvents,
  upsertHost,
} from "@bb/db";
import type { HostDaemonCommandForType } from "../../../src/internal/command-result-side-effects.js";
import { settleTurnSubmitCommandResult } from "../../../src/services/threads/thread-lifecycle.js";
import { runThreadLifecycleTransaction } from "../../../src/services/threads/lifecycle/run.js";
import { withTestHarness } from "../../helpers/test-app.js";

async function runFailure(
  errorCode: string,
  errorMessage: string,
  branchName: string | null,
): Promise<{ message?: string } | null> {
  return withTestHarness(async (harness) => {
    const { db, hub } = harness;
    const host = upsertHost(db, hub, {
      id: "host-thread-command-failure-copy",
      name: "Thread Command Failure Copy Host",
    });
    const { project } = createProject(db, hub, {
      name: "Thread Command Failure Copy Project",
      source: {
        type: "local_path",
        hostId: host.id,
        path: "/tmp/thread-command-failure-copy",
      },
    });
    const environment = createEnvironment(db, hub, {
      hostId: host.id,
      projectId: project.id,
      path: "/tmp/thread-command-failure-copy/worktree",
      isGitRepo: branchName !== null,
      branchName,
      providerOwnsPath: false,
      status: "ready",
    });
    const thread = createThread(db, hub, {
      createdByUserId: getOwnerUserId(db),
      projectId: project.id,
      environmentId: environment.id,
      providerId: "codex",
      status: "idle",
    });
    runThreadLifecycleTransaction(harness.deps, thread.id, {
      type: "request.sent",
      request: {
        hostId: host.id,
        kind: "new-turn",
        requestId: "req-thread-command-failure-copy",
        syncTitle: false,
      },
      now: Date.now(),
    });
    const command = {
      type: "turn.submit",
      threadId: thread.id,
      environmentId: environment.id,
      requestId: "req-thread-command-failure-copy",
      target: { mode: "start" },
    } as HostDaemonCommandForType<"turn.submit">;

    db.transaction((tx) => {
      settleTurnSubmitCommandResult({
        command,
        deps: { ...harness.deps, db: tx, hub },
        execution: {
          createdAt: Date.now(),
          hostId: host.id,
          id: "execution-thread-command-failure-copy",
        },
        report: {
          type: "turn.submit",
          ok: false,
          errorCode,
          errorMessage,
          completedAt: Date.now(),
          executionId: "execution-thread-command-failure-copy",
        },
      });
    });

    const errorEvent = listEvents(db, { threadId: thread.id }).find(
      (event) => event.type === "system/error",
    );
    if (errorEvent === undefined) return null;
    const parsed: unknown = JSON.parse(errorEvent.data ?? "{}");
    return typeof parsed === "object" && parsed !== null
      ? (parsed as { message?: string })
      : null;
  });
}

describe("thread command failure copy", () => {
  it("names a deleted workspace path and its branch recovery action", async () => {
    const data = await runFailure(
      "path_not_found",
      "Unmanaged workspace path does not exist: /private/tmp/wt-slack-sender-fanout",
      "fix/slack-sender-fanout",
    );

    expect(data?.message).toBe(
      "This thread's workspace folder no longer exists: /private/tmp/wt-slack-sender-fanout. Restore it from branch fix/slack-sender-fanout, or archive the thread.",
    );
  });

  it("keeps the generic message for other command errors", async () => {
    const data = await runFailure("provider_rpc_error", "provider failed", null);

    expect(data?.message).toBe("Command turn.submit failed");
  });
});
