import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ExperimentalMessageActionSurface } from "@get-bb/plugin-sdk";
import { MessageActionSurfaceProvider } from "@/lib/message-action-surface";
import { nanoid } from "nanoid";
import type { Environment } from "@bb/domain";
import type {
  ThreadFailedTurn,
  ThreadResponse,
  TimelineRow,
} from "@bb/server-contract";
import { appendQuoteAndAttachmentsToDraft } from "@get-bb/plugin-sdk/internal/composer-handle";
import {
  arePromptDraftStatesEqual,
  isNativeActivityUnconfirmed,
  isPromptDraftEmpty,
  promptInputToDraft,
  restoreDraftBefore,
  type PromptDraftAttachment,
  type PromptDraftState,
  type PromptMentionLinkResolver,
} from "@bb/client-core";
import { cn } from "@bb/shared-ui/lib/utils";
import { Button } from "@bb/shared-ui/button";
import { Icon } from "@bb/shared-ui/icon";
import { PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import { OverflowFade } from "@bb/shared-ui/overflow-fade";
import { useIsCompactViewport } from "@bb/shared-ui/hooks/use-compact-viewport";
import {
  isRunningThreadRuntimeDisplayStatus,
  ThreadTimelineSurface,
  type ThreadTimelineAddToChatHandler,
  type ThreadTimelineEditMessageHandler,
  type ThreadTimelineEditMessageTarget,
  type ThreadTimelineInlineMessageEditor,
  type ThreadTimelineUnreadDividerPlacement,
  type TimelineTitleActionResolver,
  useThreadTimelineController,
} from "@/components/thread/timeline";
import type { HostConnectionNotice } from "@/components/thread/timeline/ThreadTimelineSurface";
import {
  findLatestUserRow,
  userRowToPromptInput,
} from "@/components/thread/timeline/user-row-prompt-input";
import { ThreadTimelinePanelLoadingSkeleton } from "@/components/thread/timeline/ThreadChatLoading";
import { resolveThreadOngoingIndicator } from "@/components/thread/timeline/thread-ongoing-indicator";
import { PluginThreadRail } from "@/components/plugin/PluginThreadRail";
import { collectConversationRows } from "@/lib/conversation-outline";
import { TimelineViewportProvider } from "@/lib/timeline-viewport";
import { useProviderActiveTurnDisplay } from "@/lib/provider-directory-state";
import { TimelineViewportScrollSource } from "@/lib/timeline-viewport-scroll-source";
import {
  ThreadContextCard,
  useThreadContextCardTranscriptCenteredMinWidth,
  WithoutThreadContextCard,
} from "@/components/plugin/PluginThreadContextCard";
import { BottomAnchoredScrollBody } from "@/components/ui/bottom-anchored-scroll-body";
import { PageShell } from "@/components/ui/page-shell.js";
import { appToast } from "@/components/ui/app-toast";
import { SelectionAddToChatContext } from "@/components/thread/SelectionAddToChatContext";
import type { ThreadPromptChildThreadsSection } from "@/components/promptbox/banner/ThreadPromptContextBanner";
import { isThreadDisplayStatusBannerActive } from "@/components/promptbox/banner/thread-banner-active-status";
import type { EnvironmentSummaryChrome } from "@/lib/environment-workspace-display";
import type { MachineRemovalStatus } from "@/lib/machine-removal-display";
import type { WorkspaceCheckoutDisplay } from "@bb/shared-ui/lib/workspace-checkout-display";
import { createCoreComposerActions } from "@/lib/plugin-composer-handle";
import {
  requestComposerFocus,
  subscribeComposerFocusRequests,
} from "@/lib/composer-focus-requests";
import { getThreadDisplayTitle } from "@/lib/thread-title";
import { getThreadLocationPath } from "@/lib/route-paths";
import { showMutationErrorToast } from "@/lib/mutation-errors";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { useNativeActivityUnconfirmed } from "@/hooks/useNativeActivityUnconfirmed";
import { useSecondTick } from "@/hooks/useSecondTick";
import { CONTENT_MEASURE_MAX_WIDTH_CLASS } from "@/lib/content-measure";
import { useSteerActiveThreadOnEnter } from "@/hooks/useSteerActiveThreadOnEnter";
import {
  isPendingInteractionStateUnknown,
  useChildThreads,
  useThreadPendingInteractions,
} from "@/hooks/queries/thread-queries";
import {
  useChildThreadPendingAttention,
  type ChildThreadPendingAttentionSource,
} from "@/hooks/queries/child-thread-pending-interactions";
import {
  useEditThreadMessage,
  useRetryThreadTurn,
  useSendThreadMessage,
} from "@/hooks/mutations/thread-runtime-mutations";
import type { PendingInteractionsQueryBannerProps } from "@/components/thread/pending-interactions/PendingInteractionsQueryBanner";
import type {
  ThreadComposerPermissionPolicy,
  ThreadDetailSentMessageEdit,
} from "./ThreadDetailPromptArea";
import { DeferredThreadDetailPromptArea } from "./DeferredThreadDetailPromptArea";
import {
  clearRestoredDraftRetry,
  registerRestoredDraftRetry,
} from "./restored-draft-retry";
import { useSideChatConsumerMessageActions } from "./useSideChatConsumerMessageActions";
import type { PluginMessageActionSlot } from "@/lib/plugin-slots";

const THREAD_DETAIL_COMPOSER_ID = "thread-detail-follow-up-composer";
const EMPTY_CHILD_THREAD_ITEMS: readonly ChildThreadPendingAttentionSource[] =
  [];

export type ThreadScreenPresentation =
  | { kind: "page" }
  | {
      kind: "panel";
      layout: "contained" | "document";
      measure: "page" | "panel";
      tone: "background" | "sidebar";
    }
  | { kind: "transcript"; layout: "contained" | "document" };

export interface ThreadScreenTimelineHost {
  instanceMessageActions: readonly PluginMessageActionSlot[];
  environmentHostName: string | null;
  leadingContent: ReactNode;
  messageActionSurface: ExperimentalMessageActionSurface;
  onTitleAction: TimelineTitleActionResolver | null;
  hasUnseenTimelineEvents: boolean;
  unreadDividerAutoScroll: boolean;
  unreadDividerPlacement: ThreadTimelineUnreadDividerPlacement | null;
}

export interface ThreadScreenComposerHost {
  environmentCheckout: WorkspaceCheckoutDisplay | undefined;
  environmentChrome: EnvironmentSummaryChrome | undefined;
  contextEnvironmentId: string | null;
  focusRequest: number | null;
  onCreateNewThreadInEnvironment: (() => void) | null;
  onOpenThreadInfo: (() => void) | null;
  permissionPolicy: ThreadComposerPermissionPolicy;
}

interface ThreadScreenProps {
  composer: ThreadScreenComposerHost | null;
  environment: Environment | null;
  presentation: ThreadScreenPresentation;
  projectId: string;
  resolveMentionLink: PromptMentionLinkResolver;
  thread: ThreadResponse;
  timelineEnabled: boolean;
  timelineHost: ThreadScreenTimelineHost;
}

interface SentMessageEditSession {
  draft: PromptDraftState;
  operationId: string;
  submitting: boolean;
  target: ThreadTimelineEditMessageTarget;
  threadId: string;
}

function findUserRowStatusById(
  rows: readonly TimelineRow[],
  rowId: string,
): string | null {
  for (const row of rows) {
    if (row.kind === "turn" && row.children !== null) {
      const nested = findUserRowStatusById(row.children, rowId);
      if (nested !== "missing") return nested;
    } else if (row.kind === "conversation" && row.id === rowId) {
      return row.turnRequest?.status ?? null;
    }
  }
  return "missing";
}

function hasTimelineRowId(
  rows: readonly TimelineRow[],
  rowId: string,
): boolean {
  return rows.some(
    (row) =>
      row.id === rowId ||
      (row.kind === "turn" &&
        row.children !== null &&
        hasTimelineRowId(row.children, rowId)),
  );
}

function buildHostConnectionNotice(
  thread: ThreadResponse,
  hostName: string | null,
): HostConnectionNotice | null {
  if (thread.runtime.displayStatus !== "waiting-for-host") {
    return null;
  }
  return { label: `${hostName ?? "Host"} disconnected` };
}

function resolveEnvironmentGoneStatus(
  environment: Environment | null,
): MachineRemovalStatus | "destroyed" | null {
  if (environment === null) return null;
  if (environment.hostLifecycle !== "active") return environment.hostLifecycle;
  return environment.status === "destroyed" ? "destroyed" : null;
}

export function useThreadComposerAddToChat(thread: {
  id: string;
  projectId: string;
}): ThreadTimelineAddToChatHandler {
  const isCompactViewport = useIsCompactViewport();
  const promptDraft = useMemo(
    () =>
      getPromptDraftAccessor({
        kind: "thread",
        projectId: thread.projectId,
        threadId: thread.id,
      }),
    [thread.id, thread.projectId],
  );
  return useCallback(
    (text: string, attachments?: readonly PromptDraftAttachment[]) => {
      if (isCompactViewport && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      const composerActions = createCoreComposerActions({
        ...promptDraft,
        focus: () => requestComposerFocus(promptDraft.storageKey),
      });
      composerActions.replace((current) =>
        appendQuoteAndAttachmentsToDraft(current, text, attachments ?? []),
      );
      composerActions.focus();
    },
    [isCompactViewport, promptDraft],
  );
}

function useChildThreadsSection(
  threadId: string,
  enabled: boolean,
): ThreadPromptChildThreadsSection | null {
  const childThreadSubsetQuery = useChildThreads({
    enabled,
    parentThreadId: threadId,
  });
  const activityNow = useSecondTick(
    childThreadSubsetQuery.data?.some(
      (entry) => entry.runtime.nativeActivity !== undefined,
    ) === true,
  );
  const childThreadsSection = useMemo(() => {
    const list = enabled ? (childThreadSubsetQuery.data ?? []) : [];
    const activeItems = list
      .filter(
        (entry) =>
          entry.originKind === null &&
          ((isThreadDisplayStatusBannerActive(entry.runtime.displayStatus) &&
            !isNativeActivityUnconfirmed(entry.runtime, activityNow)) ||
            entry.hasPendingInteraction ||
            entry.listIndicator === "check-terminal"),
      )
      .sort((left, right) =>
        left.hasPendingInteraction === right.hasPendingInteraction
          ? right.latestAttentionAt - left.latestAttentionAt
          : left.hasPendingInteraction
            ? -1
            : 1,
      )
      .map((entry) => ({
        id: entry.id,
        title: getThreadDisplayTitle(entry),
        href: getThreadLocationPath({
          projectId: entry.projectId,
          threadId: entry.id,
        }),
        hasPendingInteraction: entry.hasPendingInteraction,
        hasTerminalAttention: entry.listIndicator === "check-terminal",
      }));
    if (activeItems.length === 0) return null;
    return { items: activeItems };
  }, [activityNow, childThreadSubsetQuery.data, enabled]);
  const childPendingInteractions = useChildThreadPendingAttention(
    childThreadsSection?.items ?? EMPTY_CHILD_THREAD_ITEMS,
  );
  return useMemo((): ThreadPromptChildThreadsSection | null => {
    if (!childThreadsSection) return null;
    const pendingInteractions = childPendingInteractions
      .flatMap((child) =>
        child.interactions.map((interaction) => ({
          childThreadId: child.childThreadId,
          childTitle: child.childTitle,
          href: child.href,
          interaction,
        })),
      )
      .sort(
        (left, right) =>
          right.interaction.createdAt - left.interaction.createdAt,
      );
    return { ...childThreadsSection, pendingInteractions };
  }, [childThreadsSection, childPendingInteractions]);
}

interface UseSentMessageEditingArgs {
  canStartEdit: boolean;
  projectId: string;
  threadId: string;
  timelineLoading: boolean;
  timelineRows: readonly TimelineRow[];
}

interface DiscardedSentMessageEdit {
  operationId: string;
  unsavedDraft: PromptDraftState | null;
}

function unsavedSentMessageEditDraft(
  session: SentMessageEditSession,
): PromptDraftState | null {
  if (
    isPromptDraftEmpty(session.draft) ||
    arePromptDraftStatesEqual(
      session.draft,
      promptInputToDraft(session.target.input),
    )
  ) {
    return null;
  }
  return session.draft;
}

function useSentMessageEditing({
  canStartEdit,
  projectId,
  threadId,
  timelineLoading,
  timelineRows,
}: UseSentMessageEditingArgs) {
  const editMessage = useEditThreadMessage();
  const [sentMessageEditSession, setSentMessageEditSession] =
    useState<SentMessageEditSession | null>(null);
  const [sentMessageEditHostElement, setSentMessageEditHostElement] =
    useState<HTMLDivElement | null>(null);
  const activeSentMessageEditSession =
    sentMessageEditSession?.threadId === threadId
      ? sentMessageEditSession
      : null;
  const canEditSentMessages =
    canStartEdit && sentMessageEditSession === null && !editMessage.isPending;
  const autoRestoredRef = useRef<{
    draft: PromptDraftState;
    previousDraft: PromptDraftState;
    rowId: string;
    threadId: string;
  } | null>(null);
  const handleEditSentMessage = useCallback<ThreadTimelineEditMessageHandler>(
    (target: ThreadTimelineEditMessageTarget) => {
      if (target.restoreToComposer) {
        const promptDraft = getPromptDraftAccessor({
          kind: "thread",
          projectId,
          threadId,
        });
        const previousDraft = promptDraft.getCurrent();
        promptDraft.setDraft(
          restoreDraftBefore(previousDraft, promptInputToDraft(target.input)),
        );
        autoRestoredRef.current = {
          draft: promptDraft.getCurrent(),
          previousDraft,
          rowId: target.messageId,
          threadId,
        };
        registerRestoredDraftRetry(
          threadId,
          isPromptDraftEmpty(previousDraft)
            ? promptDraft.getCurrent()
            : promptInputToDraft(target.input),
          target.requestId,
        );
        requestComposerFocus(promptDraft.storageKey);
        return;
      }
      if (!canEditSentMessages) {
        return;
      }
      setSentMessageEditHostElement(null);
      setSentMessageEditSession({
        draft: promptInputToDraft(target.input),
        operationId: nanoid(),
        submitting: false,
        target,
        threadId,
      });
    },
    [canEditSentMessages, projectId, threadId],
  );
  const sentMessageEditThreadId = sentMessageEditSession?.threadId ?? null;
  const sentMessageEditTargetMessageId =
    sentMessageEditSession?.target.messageId ?? null;
  const sentMessageEditTargetStillPresent =
    sentMessageEditThreadId === threadId &&
    sentMessageEditTargetMessageId !== null
      ? hasTimelineRowId(timelineRows, sentMessageEditTargetMessageId)
      : true;
  const shouldDiscardMissingSentMessageEdit =
    sentMessageEditThreadId !== null &&
    sentMessageEditThreadId === threadId &&
    sentMessageEditSession?.submitting === false &&
    !timelineLoading &&
    !sentMessageEditTargetStillPresent;
  const [discardedSentMessageEdit, setDiscardedSentMessageEdit] =
    useState<DiscardedSentMessageEdit | null>(null);
  const handledDiscardOperationIdRef = useRef<string | null>(null);
  if (shouldDiscardMissingSentMessageEdit && sentMessageEditSession !== null) {
    setSentMessageEditHostElement(null);
    setSentMessageEditSession(null);
    setDiscardedSentMessageEdit({
      operationId: sentMessageEditSession.operationId,
      unsavedDraft: unsavedSentMessageEditDraft(sentMessageEditSession),
    });
  }
  const latestUserRow = findLatestUserRow(timelineRows);
  const latestUserRowId = latestUserRow?.id ?? null;
  const latestUserRowStatus = latestUserRow?.turnRequest?.status ?? null;
  const seenLatestUserRowRef = useRef<{
    baselineId: string | null;
    id: string | null;
    status: string | null;
    threadId: string;
  } | null>(null);
  useEffect(() => {
    const seen = seenLatestUserRowRef.current;
    const previous = seen?.threadId === threadId ? seen : null;
    if (timelineLoading) {
      seenLatestUserRowRef.current = null;
      return;
    }
    const baselineId =
      previous === null ? latestUserRowId : previous.baselineId;
    seenLatestUserRowRef.current = {
      baselineId,
      id: latestUserRowId,
      status: latestUserRowStatus,
      threadId,
    };
    const becameUndelivered =
      latestUserRow !== null &&
      latestUserRowStatus === "undelivered" &&
      previous !== null &&
      (previous.id === latestUserRowId
        ? previous.status !== "undelivered"
        : latestUserRowId !== baselineId);
    const restored = autoRestoredRef.current;
    if (restored !== null && restored.threadId === threadId) {
      const restoredRowStatus = findUserRowStatusById(
        timelineRows,
        restored.rowId,
      );
      if (restoredRowStatus !== "undelivered") {
        autoRestoredRef.current = null;
        clearRestoredDraftRetry(restored.threadId);
        if (restoredRowStatus !== "missing") {
          const restoredDraftAccessor = getPromptDraftAccessor({
            kind: "thread",
            projectId,
            threadId,
          });
          if (
            arePromptDraftStatesEqual(
              restoredDraftAccessor.getCurrent(),
              restored.draft,
            )
          ) {
            restoredDraftAccessor.setDraft(restored.previousDraft);
          }
        }
      }
    }
    if (!becameUndelivered) {
      return;
    }
    const promptDraft = getPromptDraftAccessor({
      kind: "thread",
      projectId,
      threadId,
    });
    if (!isPromptDraftEmpty(promptDraft.getCurrent())) {
      return;
    }
    const restoredDraft = promptInputToDraft(
      userRowToPromptInput(latestUserRow),
    );
    const previousDraft = promptDraft.getCurrent();
    promptDraft.setDraft(restoredDraft);
    autoRestoredRef.current = {
      draft: promptDraft.getCurrent(),
      previousDraft,
      rowId: latestUserRowId ?? "",
      threadId,
    };
    registerRestoredDraftRetry(
      threadId,
      promptDraft.getCurrent(),
      latestUserRow.turnRequest?.requestId ?? null,
    );
    requestComposerFocus(promptDraft.storageKey);
  }, [
    latestUserRow,
    latestUserRowId,
    latestUserRowStatus,
    projectId,
    threadId,
    timelineLoading,
    timelineRows,
  ]);
  useEffect(() => {
    if (
      discardedSentMessageEdit === null ||
      handledDiscardOperationIdRef.current ===
        discardedSentMessageEdit.operationId
    ) {
      return;
    }
    handledDiscardOperationIdRef.current = discardedSentMessageEdit.operationId;
    if (discardedSentMessageEdit.unsavedDraft === null) {
      appToast.warning("The message being edited is no longer available.");
      return;
    }
    getPromptDraftAccessor({
      kind: "thread",
      projectId,
      threadId,
    }).restoreUnsent(discardedSentMessageEdit.unsavedDraft);
    appToast.warning("Your message edit is in the composer", {
      description: "The message being edited is no longer available.",
    });
  }, [discardedSentMessageEdit, projectId, threadId]);
  const activeSentMessageEditOperationId =
    activeSentMessageEditSession?.operationId ?? null;
  const updateSentMessageEditDraft = useCallback(
    (update: (current: PromptDraftState) => PromptDraftState) => {
      setSentMessageEditSession((current) =>
        current?.operationId === activeSentMessageEditOperationId
          ? { ...current, draft: update(current.draft) }
          : current,
      );
    },
    [activeSentMessageEditOperationId],
  );
  const closeSentMessageEdit = useCallback((operationId: string) => {
    setSentMessageEditSession((current) =>
      current?.operationId === operationId ? null : current,
    );
  }, []);
  const setSentMessageEditSubmitting = useCallback(
    (operationId: string, submitting: boolean) => {
      setSentMessageEditSession((current) =>
        current?.operationId === operationId
          ? { ...current, submitting }
          : current,
      );
    },
    [],
  );
  const cancelSentMessageEdit = useCallback(() => {
    if (!activeSentMessageEditSession) {
      return;
    }
    closeSentMessageEdit(activeSentMessageEditSession.operationId);
  }, [activeSentMessageEditSession, closeSentMessageEdit]);
  const submitSentMessageEdit = useCallback<
    ThreadDetailSentMessageEdit["onSubmit"]
  >(
    (target) => {
      if (!activeSentMessageEditSession) {
        return;
      }
      const session = activeSentMessageEditSession;
      const execution = target.execution;
      setSentMessageEditSubmitting(session.operationId, true);
      void editMessage
        .mutateAsync({
          id: session.threadId,
          operationId: session.operationId,
          expectedRequestSequence: session.target.expectedRequestSequence,
          input: target.input,
          ...(execution
            ? {
                model: execution.model,
                permissionMode: execution.permissionMode,
                reasoningLevel: execution.reasoningLevel,
                executionInputSources: execution.executionInputSources,
                ...(execution.supportsServiceTier && execution.serviceTier
                  ? { serviceTier: execution.serviceTier }
                  : {}),
              }
            : {}),
        })
        .then(() => {
          closeSentMessageEdit(session.operationId);
        })
        .catch((error) => {
          setSentMessageEditSubmitting(session.operationId, false);
          showMutationErrorToast({
            error,
            fallbackMessage: "Failed to edit the message",
            lifecycleOperation: "edit_message",
          });
        });
    },
    [
      activeSentMessageEditSession,
      closeSentMessageEdit,
      editMessage,
      setSentMessageEditSubmitting,
    ],
  );
  const activeSentMessageEditTargetMessageId =
    activeSentMessageEditSession?.target.messageId ?? null;
  const inlineMessageEditor = useMemo<
    ThreadTimelineInlineMessageEditor | undefined
  >(
    () =>
      activeSentMessageEditTargetMessageId !== null
        ? {
            messageId: activeSentMessageEditTargetMessageId,
            onHostElementChange: setSentMessageEditHostElement,
          }
        : undefined,
    [activeSentMessageEditTargetMessageId],
  );
  const sentMessageEdit = useMemo<ThreadDetailSentMessageEdit | undefined>(
    () =>
      activeSentMessageEditSession
        ? {
            draft: activeSentMessageEditSession.draft,
            hostElement: sentMessageEditHostElement,
            isSubmitting: editMessage.isPending,
            operationId: activeSentMessageEditSession.operationId,
            onCancel: cancelSentMessageEdit,
            onSubmit: submitSentMessageEdit,
            updateDraft: updateSentMessageEditDraft,
          }
        : undefined,
    [
      activeSentMessageEditSession,
      cancelSentMessageEdit,
      editMessage.isPending,
      sentMessageEditHostElement,
      submitSentMessageEdit,
      updateSentMessageEditDraft,
    ],
  );
  return {
    handleEditSentMessage: canEditSentMessages
      ? handleEditSentMessage
      : undefined,
    inlineMessageEditor,
    sentMessageEdit,
  };
}

function useComposerFocusRequestKey(
  storageKey: string,
  focusRequest: number | undefined,
): string | number {
  const [nonce, setNonce] = useState(0);
  useEffect(
    () =>
      subscribeComposerFocusRequests(storageKey, () =>
        setNonce((current) => current + 1),
      ),
    [storageKey],
  );
  return focusRequest === undefined ? nonce : `${nonce}:${focusRequest}`;
}

function FailedTurnNotice({
  failedTurn,
  threadId,
}: {
  failedTurn: ThreadFailedTurn;
  threadId: string;
}) {
  const retry = useRetryThreadTurn();

  return (
    <PromptStackCard ariaLabel="Failed turn" className="mb-2 overflow-hidden">
      <div
        role="status"
        className="flex min-h-8 items-center gap-1.5 py-1 pr-1 pl-3 text-xs"
      >
        <Icon
          name="AlertTriangle"
          className="size-3.5 shrink-0 text-warning-text"
          aria-hidden="true"
        />
        <span className="shrink-0 font-medium text-foreground">
          {failedTurn.inputAccepted ? "Turn failed" : "Not delivered"}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {failedTurn.inputAccepted
            ? "The agent stopped before finishing this turn."
            : "The agent never received this message."}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2"
          disabled={retry.isPending}
          onClick={() =>
            retry.mutate({
              threadId,
              turnRequestId: failedTurn.turnRequestId,
            })
          }
        >
          {failedTurn.inputAccepted ? "Continue" : "Resend"}
        </Button>
      </div>
    </PromptStackCard>
  );
}

export function ThreadScreen({
  composer,
  environment,
  presentation,
  projectId,
  resolveMentionLink,
  thread,
  timelineEnabled,
  timelineHost,
}: ThreadScreenProps) {
  const timeline = useThreadTimelineController({
    enabled: timelineEnabled,
    threadId: thread.id,
  });
  const activeTurnDisplay = useProviderActiveTurnDisplay(thread.providerId);
  const transcriptCenteredMinWidth =
    useThreadContextCardTranscriptCenteredMinWidth();
  const pendingInteractionsQuery = useThreadPendingInteractions(thread.id);
  const pendingInteractions = pendingInteractionsQuery.data ?? [];
  const hasPendingInteraction = pendingInteractions.length > 0;
  const pendingInteractionsInitialLoading = isPendingInteractionStateUnknown(
    pendingInteractionsQuery.data,
    pendingInteractionsQuery.isFetching,
  );
  const pendingInteractionsUnavailable =
    pendingInteractions.length === 0 && pendingInteractionsQuery.isError;
  const nativeActivityUnconfirmed = useNativeActivityUnconfirmed(
    thread.runtime,
  );
  const sideChatInstanceMessageActions =
    useSideChatConsumerMessageActions(thread);
  const instanceMessageActions = useMemo(
    () =>
      presentation.kind !== "page" ||
      sideChatInstanceMessageActions.length === 0
        ? timelineHost.instanceMessageActions
        : [
            ...timelineHost.instanceMessageActions,
            ...sideChatInstanceMessageActions,
          ],
    [
      presentation.kind,
      sideChatInstanceMessageActions,
      timelineHost.instanceMessageActions,
    ],
  );
  const sendMessage = useSendThreadMessage();
  const childThreadsSection = useChildThreadsSection(
    thread.id,
    composer !== null,
  );
  const instanceId = useId();
  const handleAddToChat = useThreadComposerAddToChat(thread);
  const draftStorageKey = useMemo(
    () =>
      getPromptDraftAccessor({
        kind: "thread",
        projectId: thread.projectId,
        threadId: thread.id,
      }).storageKey,
    [thread.id, thread.projectId],
  );
  const composerFocusRequestKey = useComposerFocusRequestKey(
    draftStorageKey,
    composer?.focusRequest ?? undefined,
  );
  const { timelineLoading, timelineRows } = timeline;
  const messageRowIds = useMemo(
    () => new Set(collectConversationRows(timelineRows).map((row) => row.id)),
    [timelineRows],
  );
  const failedTurn =
    thread.failedTurn !== null && !thread.failedTurn.retryQueued
      ? thread.failedTurn
      : null;
  const isThreadTimelinePending = timelineLoading && timelineRows.length === 0;

  const { handleEditSentMessage, inlineMessageEditor, sentMessageEdit } =
    useSentMessageEditing({
      canStartEdit:
        composer !== null &&
        thread.canEditMessages &&
        !hasPendingInteraction &&
        !sendMessage.isPending &&
        !isThreadTimelinePending,
      projectId: thread.projectId,
      threadId: thread.id,
      timelineLoading,
      timelineRows,
    });

  const steerActiveThreadOnEnter = useSteerActiveThreadOnEnter();
  const isPanelPresentation = presentation.kind !== "page";
  const panelOngoingIndicator = resolveThreadOngoingIndicator({
    displayStatus: thread.runtime.displayStatus,
    activeBackgroundAgentCount: thread.activeBackgroundAgentCount,
    nativeTerminal: thread.nativeTerminal === true,
    activeBackgroundCommandCount: timeline.activeBackgroundCommands.length,
    activeWorkflowCount: timeline.activeWorkflows.length,
    isStopping: thread.status === "stopping",
    isTurnSubmitting: sendMessage.isPending,
    nativeActivityUnconfirmed,
    timelineLoading,
    threadStatus: thread.status,
  });
  const showOngoingIndicator = isPanelPresentation
    ? panelOngoingIndicator.show && !hasPendingInteraction
    : thread.status !== "stopping" &&
      !hasPendingInteraction &&
      isRunningThreadRuntimeDisplayStatus(thread.runtime.displayStatus) &&
      thread.status !== "idle" &&
      !nativeActivityUnconfirmed &&
      !isThreadTimelinePending;
  const selectionAddToChat = composer ? handleAddToChat : undefined;
  const surface = (
    <SelectionAddToChatContext.Provider value={selectionAddToChat}>
      <MessageActionSurfaceProvider value={timelineHost.messageActionSurface}>
        <ThreadTimelineSurface
          activeThinking={timeline.activeThinking}
          activeTurnDisplay={activeTurnDisplay}
          contextBoundarySeq={timeline.contextBoundarySeq}
          hasOlderTimelineRows={timeline.hasOlderTimelineRows}
          hasUnseenTimelineEvents={timelineHost.hasUnseenTimelineEvents}
          hostConnectionNotice={buildHostConnectionNotice(
            thread,
            timelineHost.environmentHostName,
          )}
          isCatchingUpTimeline={timeline.isCatchingUpTimeline}
          isLoadingOlderTimelineRows={timeline.isLoadingOlderTimelineRows}
          isThreadTimelinePending={
            isThreadTimelinePending &&
            !(isPanelPresentation && showOngoingIndicator)
          }
          timelineError={Boolean(timeline.timelineError)}
          loadingContent={
            isPanelPresentation ? (
              <ThreadTimelinePanelLoadingSkeleton />
            ) : undefined
          }
          timelineErrorClassName={
            isPanelPresentation ? "mx-2 mt-4 text-destructive" : undefined
          }
          leadingContent={timelineHost.leadingContent}
          instanceMessageActions={instanceMessageActions}
          onEditMessage={handleEditSentMessage}
          inlineMessageEditor={inlineMessageEditor}
          onLoadOlderRows={timeline.loadOlderTimelineRows}
          onPinnedToLatestRows={timeline.releaseRowsAboveLatestWindow}
          onTitleAction={timelineHost.onTitleAction ?? undefined}
          projectId={projectId}
          resolveMentionLink={resolveMentionLink}
          showOngoingIndicator={showOngoingIndicator}
          ongoingIndicatorLabel={
            isPanelPresentation ? panelOngoingIndicator.label : undefined
          }
          timelineRows={timelineRows}
          isStopping={thread.status === "stopping"}
          stoppingAnchorAt={thread.updatedAt}
          threadId={thread.id}
          threadIsActive={thread.status === "active"}
          threadRuntimeDisplayStatus={thread.runtime.displayStatus}
          unreadDividerAutoScroll={timelineHost.unreadDividerAutoScroll}
          unreadDividerPlacement={timelineHost.unreadDividerPlacement}
        />
      </MessageActionSurfaceProvider>
    </SelectionAddToChatContext.Provider>
  );

  const pendingInteractionsGate: PendingInteractionsQueryBannerProps | null =
    !isPanelPresentation
      ? null
      : pendingInteractionsUnavailable
        ? {
            state: "error",
            isRetrying: pendingInteractionsQuery.isFetching,
            onRetry: () => void pendingInteractionsQuery.refetch(),
          }
        : pendingInteractionsInitialLoading
          ? { state: "loading" }
          : null;
  const chrome = composer?.environmentChrome;
  const promptArea = composer ? (
    <DeferredThreadDetailPromptArea
      composerId={
        presentation.kind === "page"
          ? THREAD_DETAIL_COMPOSER_ID
          : `${THREAD_DETAIL_COMPOSER_ID}-${instanceId}`
      }
      isPrimaryComposer={presentation.kind === "page"}
      permissionPolicy={composer.permissionPolicy}
      contextWindowUsage={timeline.contextWindowUsage}
      environmentCheckout={composer.environmentCheckout}
      environmentCompactLabel={chrome?.environmentCompactLabel}
      environmentHost={chrome?.environmentHost}
      environmentIcon={chrome?.environmentIcon}
      environmentLabel={chrome?.environmentLabel}
      environmentMachineProvider={chrome?.environmentMachineProvider}
      environmentProviderName={chrome?.environmentProviderName}
      canRestoreEnvironment={thread.canRestoreEnvironment}
      environmentGoneStatus={resolveEnvironmentGoneStatus(environment)}
      environmentHostId={environment?.hostId}
      onCreateNewThreadInEnvironment={
        composer.onCreateNewThreadInEnvironment ?? undefined
      }
      onOpenThreadInfo={composer.onOpenThreadInfo ?? undefined}
      projectId={projectId}
      resolveMentionLink={resolveMentionLink}
      composerFocusRequestKey={composerFocusRequestKey}
      sendMessage={sendMessage}
      sentMessageEdit={sentMessageEdit}
      steerActiveThreadOnEnter={steerActiveThreadOnEnter}
      pendingInteractions={pendingInteractions}
      pendingInteractionsInitialLoading={pendingInteractionsInitialLoading}
      pendingInteractionsGate={pendingInteractionsGate}
      queuedMessageCount={thread.queuedMessageCount}
      workspaceSharingThreadCount={thread.workspaceSharing?.threadCount ?? null}
      pendingTodos={timeline.pendingTodos}
      activePromptMode={timeline.activePromptMode}
      goal={timeline.goal}
      providerCommands={timeline.providerCommands}
      executionOptionsPending={
        timeline.timelineLoading || Boolean(timeline.timelineError)
      }
      sessionOptions={timeline.sessionOptions}
      modelFallback={timeline.modelFallback}
      activeWorkflows={timeline.activeWorkflows}
      activeBackgroundCommands={timeline.activeBackgroundCommands}
      childThreadsSection={childThreadsSection}
      contextEnvironmentId={composer.contextEnvironmentId}
      thread={thread}
    />
  ) : null;

  const composerFooter =
    promptArea !== null ? (
      <>
        {failedTurn !== null ? (
          <FailedTurnNotice
            key={failedTurn.turnRequestId}
            failedTurn={failedTurn}
            threadId={thread.id}
          />
        ) : null}
        {promptArea}
      </>
    ) : null;

  switch (presentation.kind) {
    case "page":
      return (
        <div
          data-thread-window=""
          className="flex h-full min-h-0 min-w-0 flex-col overflow-clip"
        >
          <TimelineViewportProvider
            key={thread.id}
            messageIds={messageRowIds}
            threadId={thread.id}
          >
            <PageShell
              scrollBehavior="bottom-anchor"
              scrollAnchorThreadId={thread.id}
              scrollAnchorMode={
                timelineHost.hasUnseenTimelineEvents ? "latest" : "restore"
              }
              scrollContentCenteredMinWidthPx={transcriptCenteredMinWidth}
              shellClassName="!mx-0 !mt-0 md:!mx-0 md:!mt-0"
              scrollAreaClassName="scroll-pt-4 max-md:pointer-coarse:scroll-pt-7"
              contentClassName="gap-2 pt-4 max-md:pointer-coarse:pt-7"
              footerClassName="chat-prompt-box"
              footer={composerFooter}
              scrollOverlay={
                <>
                  <ThreadContextCard />
                  <TimelineViewportScrollSource />
                  <PluginThreadRail
                    threadId={thread.id}
                    projectId={projectId}
                    environmentId={thread.environmentId}
                  />
                </>
              }
            >
              {surface}
            </PageShell>
          </TimelineViewportProvider>
        </div>
      );
    case "panel":
      return (
        <WithoutThreadContextCard>
          <ThreadScreenPanelShell
            presentation={presentation}
            promptArea={composerFooter}
            surface={surface}
            threadId={thread.id}
          />
        </WithoutThreadContextCard>
      );
    case "transcript":
      return (
        <WithoutThreadContextCard>
          {presentation.layout === "contained" ? (
            <div className="min-h-0 flex-1 overflow-y-auto bg-background px-2 pb-3 pt-3">
              {surface}
            </div>
          ) : (
            <div className="bg-background px-2 pb-3 pt-3">{surface}</div>
          )}
        </WithoutThreadContextCard>
      );
  }
}

function ThreadScreenPanelShell({
  presentation,
  promptArea,
  surface,
  threadId,
}: {
  presentation: Extract<ThreadScreenPresentation, { kind: "panel" }>;
  promptArea: ReactNode;
  surface: ReactNode;
  threadId: string;
}) {
  const { layout, measure, tone } = presentation;
  const surfaceClassName = tone === "sidebar" ? "bg-sidebar" : "bg-background";
  const pageWidthClassName = CONTENT_MEASURE_MAX_WIDTH_CLASS;
  const maxWidthClassName =
    measure === "page" ? pageWidthClassName : "max-w-none";
  const footer = (
    <div className={cn("relative", surfaceClassName)}>
      <OverflowFade placement="above" tone={tone} />
      <div
        className={cn(
          "px-4 pb-4 pt-2",
          layout === "contained" && ["mx-auto w-full", pageWidthClassName],
        )}
      >
        {promptArea}
      </div>
    </div>
  );
  if (layout === "document") {
    return (
      <div
        key={threadId}
        data-thread-window=""
        data-surface-tone={tone}
        className={cn("flex min-w-0 flex-col", surfaceClassName)}
      >
        <div
          className={cn(
            "mx-auto flex w-full min-w-0 flex-col",
            measure === "page" ? "px-4 pb-3 pt-3" : "px-2 pb-3 pt-3",
            measure === "page" ? pageWidthClassName : "max-w-none",
          )}
        >
          {surface}
        </div>
        <div className="sticky bottom-0 z-20">{footer}</div>
      </div>
    );
  }
  return (
    <div
      data-thread-window=""
      data-surface-tone={tone}
      className="flex min-h-0 flex-1 flex-col"
    >
      <BottomAnchoredScrollBody
        key={threadId}
        scrollAreaClassName={cn(
          surfaceClassName,
          "scroll-pt-4 max-md:pointer-coarse:scroll-pt-7",
        )}
        contentClassName={
          measure === "page"
            ? "!pb-3 !pt-4 max-md:pointer-coarse:!pt-7"
            : "!px-2 !pb-3 !pt-4 max-md:pointer-coarse:!pt-7"
        }
        maxWidthClassName={maxWidthClassName}
        footer={footer}
        scrollAnchorThreadId={threadId}
      >
        {surface}
      </BottomAnchoredScrollBody>
    </div>
  );
}
