import { getEnvironment, getThread } from "@bb/db";
import type { PromptInput, ProvisioningTranscriptEntry } from "@bb/domain";
import type {
  LoggedPendingInteractionWorkSessionDeps,
  LoggedWorkSessionDeps,
} from "../../types.js";
import { appendThreadProvisioningEvent } from "./thread-events.js";
import {
  generateAndApplyThreadTitle,
  readTitleInput,
  type ThreadMetadataGenerationOutcome,
} from "./title-generation.js";
import { dispatchThreadRenameCommand } from "./thread-commands.js";
import { runtimeErrorLogFields } from "../lib/error-log-fields.js";
import { perDbRegistry } from "../lib/per-db-registry.js";

const pendingTitles = new WeakMap<object, Map<string, Promise<void>>>();

interface ThreadTitleGenerationArgs {
  input: PromptInput[];
  projectId: string;
  threadId: string;
}

interface ThreadMetadataInferenceArgs {
  input: PromptInput[];
  provisioningId: string;
  threadId: string;
  writeTranscript: boolean;
}

interface ThreadMetadataInferenceResult {
  titleApplied: boolean;
  title: string | null;
}

interface MetadataCompletedEntryArgs {
  outcome: ThreadMetadataGenerationOutcome;
  startedAt: number;
}

function metadataCompletedEntry(
  args: MetadataCompletedEntryArgs,
): ProvisioningTranscriptEntry {
  const titleGenerated = Boolean(args.outcome.metadata?.title);
  return {
    type: "step",
    key: "metadata-completed",
    text: titleGenerated ? "Generated title" : "No title generated",
    status: "completed",
    startedAt: args.startedAt,
    metadata: {
      durationMs: args.outcome.durationMs,
      titleGenerated,
      ...(args.outcome.reason ? { reason: args.outcome.reason } : {}),
    },
  };
}

export async function inferThreadMetadata(
  deps: LoggedWorkSessionDeps,
  args: ThreadMetadataInferenceArgs,
): Promise<ThreadMetadataInferenceResult> {
  const startedAt = Date.now();
  const provisioningId = args.provisioningId;
  if (args.writeTranscript) {
    appendThreadProvisioningEvent(deps, {
      threadId: args.threadId,
      environmentId: null,
      provisioningId,
      status: "active",
      entries: [
        {
          type: "step",
          key: "metadata-started",
          text: "Generating title",
          status: "started",
          startedAt,
        },
      ],
    });
  }

  const { outcome, titleApplied } = await generateAndApplyThreadTitle(deps, {
    input: args.input,
    threadId: args.threadId,
  });

  if (args.writeTranscript) {
    appendThreadProvisioningEvent(deps, {
      threadId: args.threadId,
      environmentId: null,
      provisioningId,
      status: "active",
      entries: [metadataCompletedEntry({ outcome, startedAt })],
    });
  }

  return {
    title:
      (titleApplied ? getThread(deps.db, args.threadId)?.title : null) ??
      outcome.metadata?.title ??
      null,
    titleApplied,
  };
}

async function inferThreadTitle(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: ThreadTitleGenerationArgs,
): Promise<void> {
  const { outcome, titleApplied } = await generateAndApplyThreadTitle(deps, {
    input: await readTitleInput(deps, args),
    threadId: args.threadId,
  });
  if (!titleApplied) return;
  const thread = getThread(deps.db, args.threadId);
  const title = thread?.title ?? outcome.metadata?.title;
  const environment = thread?.environmentId
    ? getEnvironment(deps.db, thread.environmentId)
    : null;
  if (
    !thread ||
    !title ||
    !environment ||
    (thread.status !== "active" && thread.status !== "idle")
  )
    return;
  dispatchThreadRenameCommand(deps, {
    environment: { id: environment.id, hostId: environment.hostId },
    providerId: thread.providerId,
    threadId: thread.id,
    title,
  });
}

export function startThreadTitleGeneration(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: ThreadTitleGenerationArgs,
): void {
  const pending = perDbRegistry(pendingTitles, deps.db);
  if (pending.has(args.threadId)) return;
  const settled = inferThreadTitle(deps, args)
    .catch((error) =>
      deps.logger.warn(
        {
          threadId: args.threadId,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Failed to generate thread title",
      ),
    )
    .finally(() => pending.delete(args.threadId));
  pending.set(args.threadId, settled);
}

export async function threadTitleSettled(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db">,
  threadId: string,
): Promise<void> {
  await perDbRegistry(pendingTitles, deps.db).get(threadId);
}
