import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import type {
  TimelineConversationAttachments,
  TimelineRowBase,
  TimelineUserConversationRow,
} from "@bb/server-contract";
import type { PromptTextMention } from "@bb/domain";
import { fileNameFromPath } from "@bb/thread-view";
import { isNonImeKey } from "@bb/shared-ui/lib/ime-keyboard";
import { cn } from "@bb/shared-ui/lib/utils";
import {
  AUTHORED_MARKDOWN_THREAD_MENTIONS,
  MarkdownPreview,
  type MarkdownThreadMentions,
} from "../../ui/markdown-preview.js";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing.js";
import {
  parseLocalFileHref,
  resolveRelativeLocalFileHref,
} from "@/components/ui/markdown-local-file-link.js";
import type { PromptMentionLinkResolver } from "@bb/client-core";
import {
  computeMutedPrefixLength,
  parseAutomationDueMessage,
} from "@bb/client-core";
import type { TimelineTitleActionResolver } from "./TimelineTitleView.js";
import type { UserAttachmentImageSrcResolver } from "./types.js";
import {
  ConversationAttachments,
  buildAttachmentItems,
  type ConversationAttachmentItems,
} from "./ConversationAttachments.js";
import {
  GeneratedConversationMessage,
  generatedConversationBodySlice,
} from "./GeneratedConversationMessage.js";
import {
  clipMentionTextToVisibleRange,
  shiftMentionsToTextRange,
} from "./ConversationMessageMentions.js";
import type { MarkdownPromptMentions } from "@/components/ui/markdown-prompt-mentions.js";
import type { MarkdownMessageDirectives } from "@/components/ui/markdown-message-directives.js";
import {
  MessageCodeFences,
  useMessageDirectives,
} from "@/components/ui/message-markdown-slots.js";
import {
  boundedMarkdownPreview,
  closeUnterminatedMarkdownCodeSpan,
  USER_MESSAGE_CHAR_CAP,
} from "@bb/client-core";
import { turnRequestLabel } from "@bb/client-core";
import { resolveStreamingMarkdown } from "./streaming-markdown-split.js";
import { TurnRequestLabel } from "./TurnRequestLabel.js";
import {
  MessageActionBar,
  PROSE_COLUMN_INSET_CLASS,
} from "./MessageActionBar.js";
import {
  ConversationMessageOverflowToggle,
  useIsOverflowing,
} from "./conversation-message-overflow.js";
import {
  SelectableMessageProse,
  type MessageProseSelection,
} from "./SelectableMessageProse.js";
import type { ThreadTimelineMessageAction } from "./types.js";
import type { MessageActions } from "@/lib/plugin-message-actions";
import type { PromptDraftAttachment } from "@bb/client-core";
import {
  useMessageLinkRouting,
  useThreadTimelineNavigation,
} from "./ThreadTimelineNavigationContext";
import { markStreamTrace } from "@/lib/stream-trace";

interface ConversationMessageContentBaseProps {
  actionMetadata?: ReactNode;
  attachments: TimelineConversationAttachments | null;
  actions?: MessageActions;
  projectId?: string;
  resolveUserAttachmentImageSrc?: UserAttachmentImageSrcResolver;
  text: string;
  timestamp: number;
}

interface ConversationMessageContentUserProps extends ConversationMessageContentBaseProps {
  role: "user";
  mobileActionDisplay?: "inline" | "overflow";
  initiator: TimelineUserConversationRow["initiator"];
  mentions: readonly PromptTextMention[];
  resolveMentionLink?: PromptMentionLinkResolver;
  onTitleAction?: TimelineTitleActionResolver;
  senderThreadId: TimelineUserConversationRow["senderThreadId"];
  senderThreadProjectId?: string;
  senderThreadTitle: string | null;
  senderIsPluginSideChat: boolean;
  systemMessageKind: TimelineUserConversationRow["systemMessageKind"];
  systemMessageSubject: TimelineUserConversationRow["systemMessageSubject"];
  threadId?: string;
  turnRequest: TimelineUserConversationRow["turnRequest"];
}

type AssistantMessageRowIdentity = Pick<
  TimelineRowBase,
  "id" | "threadId" | "turnId"
>;

const COLLAPSED_MESSAGE_FADE_STYLE: CSSProperties = {
  maskImage:
    "linear-gradient(to bottom, black calc(100% - 2.5rem), transparent)",
  WebkitMaskImage:
    "linear-gradient(to bottom, black calc(100% - 2.5rem), transparent)",
};

interface ConversationMessageContentAssistantProps
  extends ConversationMessageContentBaseProps, AssistantMessageRowIdentity {
  role: "assistant";
  onSelectProse?: (selection: MessageProseSelection | null) => void;
  showActions: boolean;
  mobileActionDisplay: "inline" | "overflow";
  streaming: boolean;
  footerAdornment?: ReactNode;
  workspaceRootPath?: string;
}

type ConversationMessageContentProps =
  | ConversationMessageContentUserProps
  | ConversationMessageContentAssistantProps;

interface UserConversationMessageProps {
  actionMetadata?: ReactNode;
  attachmentItems: ConversationAttachmentItems;
  actions: MessageActions;
  initiator: TimelineUserConversationRow["initiator"];
  mentions: readonly PromptTextMention[];
  mobileActionDisplay: "inline" | "overflow";
  projectId?: string;
  resolveMentionLink?: PromptMentionLinkResolver;
  onTitleAction?: TimelineTitleActionResolver;
  senderThreadId: TimelineUserConversationRow["senderThreadId"];
  senderThreadProjectId: string | null;
  senderThreadTitle: string | null;
  senderIsPluginSideChat: boolean;
  systemMessageKind: TimelineUserConversationRow["systemMessageKind"];
  systemMessageSubject: TimelineUserConversationRow["systemMessageSubject"];
  text: string;
  timestamp: number;
  threadId?: string;
  turnRequest: TimelineUserConversationRow["turnRequest"];
}

interface AssistantConversationMessageProps extends AssistantMessageRowIdentity {
  actionMetadata?: ReactNode;
  attachmentItems: ConversationAttachmentItems;
  actions: MessageActions;
  onSelectProse?: (selection: MessageProseSelection | null) => void;
  projectId?: string;
  showActions: boolean;
  mobileActionDisplay: "inline" | "overflow";
  streaming: boolean;
  footerAdornment?: ReactNode;
  text: string;
  timestamp: number;
}

interface CollapsibleMessageTextProps {
  linkRouting?: MarkdownLinkRouting;
  mentions: readonly PromptTextMention[];
  resolveMentionLink?: PromptMentionLinkResolver;
  text: string;
  mutePrefixLength?: number;
}

function CollapsibleMessageText({
  linkRouting,
  mentions,
  resolveMentionLink,
  text,
  mutePrefixLength,
}: CollapsibleMessageTextProps) {
  const showMutedPrefix =
    typeof mutePrefixLength === "number" &&
    mutePrefixLength > 0 &&
    mutePrefixLength < text.length;
  const prefixText = showMutedPrefix ? text.slice(0, mutePrefixLength) : null;
  const bodyText = showMutedPrefix ? text.slice(mutePrefixLength) : text;
  const bodyOffset = showMutedPrefix ? mutePrefixLength : 0;

  const [isExpanded, setIsExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const exceedsCollapsedRenderCap = bodyText.length > USER_MESSAGE_CHAR_CAP;
  const collapsedPreview =
    !isExpanded && exceedsCollapsedRenderCap
      ? boundedMarkdownPreview(bodyText, USER_MESSAGE_CHAR_CAP)
      : null;
  const renderedBodyText = collapsedPreview?.text ?? bodyText;
  const body = useMemo(
    () =>
      clipMentionTextToVisibleRange({
        mentions,
        rangeStart: bodyOffset,
        text: renderedBodyText,
      }),
    [mentions, bodyOffset, renderedBodyText],
  );
  const promptMentions = useMemo<MarkdownPromptMentions>(
    () => ({
      mentions: body.mentions,
      resolveMentionLink,
    }),
    [body.mentions, resolveMentionLink],
  );
  const rawThreadMentions = useMemo<MarkdownThreadMentions>(
    () => ({
      mentions: body.mentions,
      preserveSoftBreaks: true,
    }),
    [body.mentions],
  );
  const isOverflowing = useIsOverflowing({
    axis: "vertical",
    elementRef: bodyRef,
    enabled: !isExpanded,
    measurementKey: body.text,
  });
  const showToggle = isExpanded || exceedsCollapsedRenderCap || isOverflowing;

  return (
    <>
      {prefixText !== null ? (
        <span
          className="line-clamp-1 text-muted-foreground"
          title={prefixText.trimEnd()}
        >
          {prefixText}
        </span>
      ) : null}
      <div
        ref={bodyRef}
        data-image-gallery-clipped={!isExpanded ? "" : undefined}
        className={cn(
          "break-words overflow-x-auto",
          !isExpanded && "max-h-[15lh] overflow-y-hidden",
        )}
        style={
          !isExpanded && showToggle ? COLLAPSED_MESSAGE_FADE_STYLE : undefined
        }
      >
        {collapsedPreview?.parseAsMarkdown === false ? (
          <span>{body.text}</span>
        ) : (
          <MarkdownPreview
            className="md:text-base"
            containerQuery={false}
            wideBlockLayout="contained"
            content={
              collapsedPreview?.wasCapped === true
                ? closeUnterminatedMarkdownCodeSpan(body.text)
                : body.text
            }
            promptMentions={promptMentions}
            threadMentions={rawThreadMentions}
            linkRouting={linkRouting}
          />
        )}
      </div>
      {showToggle ? (
        <ConversationMessageOverflowToggle
          expanded={isExpanded}
          onToggle={() => setIsExpanded((prev) => !prev)}
        />
      ) : null}
    </>
  );
}

const NO_MESSAGE_ACTIONS: readonly ThreadTimelineMessageAction[] = [];

export function buildAddToChatAttachments(
  attachments: TimelineConversationAttachments | null,
): PromptDraftAttachment[] {
  if (!attachments) {
    return [];
  }

  return [
    ...attachments.localImagePaths.map((path) => ({
      type: "localImage" as const,
      path,
      name: fileNameFromPath(path),
    })),
    ...attachments.localFilePaths.map((path) => {
      const detail = attachments.localFileDetails.find(
        (file) => file.path === path,
      );
      return {
        type: "localFile" as const,
        path,
        name: detail?.name ?? fileNameFromPath(path),
        ...(detail?.sizeBytes == null ? {} : { sizeBytes: detail.sizeBytes }),
      };
    }),
  ];
}

function useTouchMessageActions(alwaysVisible: boolean) {
  const [revealed, setRevealed] = useState(false);
  const messageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!revealed) return;
    const dismiss = (event: globalThis.PointerEvent) => {
      if (
        event.target instanceof Node &&
        !messageRef.current?.contains(event.target)
      ) {
        setRevealed(false);
      }
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [revealed]);
  const pointerStart = useRef<{
    x: number;
    y: number;
    selecting: boolean;
  } | null>(null);
  return {
    ref: messageRef,
    tabIndex: 0,
    role: "group",
    "aria-label": "Message",
    "aria-description":
      "Press Enter to show message actions; Escape to dismiss",
    "data-touch-actions-visible": alwaysVisible || revealed ? "true" : "false",
    onBlur: (event: FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget))
        setRevealed(false);
    },
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      if (isNonImeKey(event, "Escape")) setRevealed(false);
      if (isNonImeKey(event, "Enter") || event.key === " ") {
        event.preventDefault();
        setRevealed(true);
      }
    },
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      pointerStart.current = {
        x: event.clientX,
        y: event.clientY,
        selecting: (window.getSelection()?.toString().length ?? 0) > 0,
      };
    },
    onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
      if (
        !window.matchMedia("(pointer: coarse)").matches ||
        !(event.target instanceof Element) ||
        event.target.closest(
          'a, button, input, textarea, select, [contenteditable="true"]',
        ) ||
        (window.getSelection()?.toString().length ?? 0) > 0
      )
        return;
      event.preventDefault();
      setRevealed(true);
    },
    onClick: (event: MouseEvent<HTMLDivElement>) => {
      const target = event.target;
      const start = pointerStart.current;
      if (
        !window.matchMedia("(pointer: coarse)").matches ||
        !(target instanceof Element) ||
        target.closest(
          'a, button, input, textarea, select, [role="button"], [contenteditable="true"]',
        ) ||
        (window.getSelection()?.toString().length ?? 0) > 0 ||
        start?.selecting ||
        (start &&
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8)
      )
        return;
      setRevealed((value) => !value);
    },
  };
}

function UserConversationMessage({
  actionMetadata,
  attachmentItems,
  actions,
  initiator,
  mentions,
  projectId,
  resolveMentionLink,
  onTitleAction,
  senderThreadId,
  senderThreadProjectId,
  senderThreadTitle,
  senderIsPluginSideChat,
  systemMessageKind,
  systemMessageSubject,
  text,
  timestamp,
  threadId,
  turnRequest,
}: UserConversationMessageProps) {
  const touchActions = useTouchMessageActions(false);
  const linkRouting = useMessageLinkRouting(threadId);
  const automationDue =
    initiator === "user" ? parseAutomationDueMessage(text) : null;
  const generatedSource =
    initiator === "agent" && senderThreadId !== null
      ? {
          sourceKind: "agent" as const,
          sourceName: senderIsPluginSideChat
            ? "side chat"
            : (senderThreadTitle ?? "Agent"),
          sourceProjectId: senderThreadProjectId,
          sourceThreadId: senderThreadId,
          sourceIsPluginSideChat: senderIsPluginSideChat,
        }
      : initiator === "system"
        ? {
            sourceKind: "system" as const,
            sourceName: "BB",
            sourceProjectId: null,
            sourceThreadId: null,
            sourceIsPluginSideChat: false,
          }
        : automationDue !== null
          ? {
              sourceKind: "automation" as const,
              sourceName: "Automation",
              sourceProjectId: null,
              sourceThreadId: null,
              sourceIsPluginSideChat: false,
            }
          : null;
  if (generatedSource !== null) {
    const body =
      automationDue === null
        ? generatedConversationBodySlice({
            initiator,
            systemMessageKind,
            systemMessageSubject,
            text,
          })
        : {
            startOffset: automationDue.bodyOffset,
            text: text.slice(automationDue.bodyOffset),
          };
    const bodyMentions = shiftMentionsToTextRange({
      mentions,
      rangeStart: body.startOffset,
      rangeEnd: body.startOffset + body.text.length,
    });
    return (
      <GeneratedConversationMessage
        {...generatedSource}
        attachmentItems={attachmentItems}
        automationLink={
          automationDue === null || projectId === undefined
            ? null
            : { projectId, automationId: automationDue.automationId }
        }
        mentions={bodyMentions}
        projectId={projectId}
        resolveMentionLink={resolveMentionLink}
        onTitleAction={onTitleAction}
        systemMessageKind={systemMessageKind}
        systemMessageSubject={systemMessageSubject}
        text={body.text}
        threadId={threadId}
        timestamp={timestamp}
        turnRequest={turnRequest}
      />
    );
  }

  const mutePrefixLength = computeMutedPrefixLength(initiator, text);
  const messageText = text.trim();
  const requestLabel = turnRequestLabel(turnRequest);

  return (
    <div className="@container w-full" data-message-column="">
      <div
        {...touchActions}
        className="group/message focus-visible:outline-2 focus-visible:outline-ring ml-auto flex w-fit max-w-[88%] md:max-w-[70%] flex-col items-end"
      >
        {requestLabel ? (
          <div className="mb-1 flex items-center justify-end gap-2">
            <TurnRequestLabel
              turnRequest={turnRequest}
              icon="ArrowTurnForward"
            />
          </div>
        ) : null}
        <div className="flex w-fit max-w-full flex-col items-end">
          <div className="max-w-full rounded-xl border border-border-seam bg-surface-recessed px-4 py-2.5 text-sm md:text-base leading-relaxed text-foreground">
            {messageText ? (
              <CollapsibleMessageText
                mentions={mentions}
                resolveMentionLink={resolveMentionLink}
                linkRouting={linkRouting}
                text={text}
                mutePrefixLength={mutePrefixLength || undefined}
              />
            ) : (
              <p className="text-muted-foreground">Sent attachments</p>
            )}
            <ConversationAttachments
              align="end"
              filePaths={attachmentItems.filePaths}
              fileDetails={attachmentItems.fileDetails}
              imageItems={attachmentItems.imageItems}
              projectId={projectId}
            />
          </div>
          <MessageActionBar
            timestamp={timestamp}
            alignment="end"
            mobileActionDisplay="inline"
            actions={actions}
            metadata={actionMetadata}
          />
        </div>
      </div>
    </div>
  );
}

function AssistantConversationMessage({
  actionMetadata,
  attachmentItems,
  actions,
  id,
  onSelectProse,
  projectId,
  showActions,
  mobileActionDisplay,
  streaming,
  footerAdornment,
  text,
  timestamp,
  threadId,
  turnId,
}: AssistantConversationMessageProps) {
  useLayoutEffect(() => {
    if (streaming) {
      markStreamTrace("bb:stream-row-commit", {
        rowId: id,
        threadId: threadId ?? null,
        textLength: text.length,
      });
    }
  }, [id, streaming, text, threadId]);
  const touchActions = useTouchMessageActions(mobileActionDisplay === "inline");
  const liveMarkdown = useMemo(
    () => resolveStreamingMarkdown(text, streaming),
    [streaming, text],
  );
  const linkRouting = useMessageLinkRouting(threadId);
  const navigation = useThreadTimelineNavigation();
  const onOpenLocalFileLink = navigation?.onOpenLocalFileLink;
  const workspaceRootPath = navigation?.workspaceRootPath;

  const openDirectiveWorkspaceFile = useMemo<
    MarkdownMessageDirectives["openWorkspaceFile"]
  >(() => {
    if (onOpenLocalFileLink === undefined || workspaceRootPath === undefined) {
      return null;
    }

    return (path) => {
      const href = resolveRelativeLocalFileHref({
        baseDir: workspaceRootPath,
        href: path,
        rootPath: workspaceRootPath,
      });
      if (href === null) {
        return false;
      }
      const link = parseLocalFileHref({
        absoluteLinks: { kind: "contained", rootPath: workspaceRootPath },
        href,
      });
      return link === null ? false : onOpenLocalFileLink(link);
    };
  }, [onOpenLocalFileLink, workspaceRootPath]);
  const slotMessage = useMemo(
    () => ({ id, threadId, turnId, projectId: projectId ?? null }),
    [id, threadId, turnId, projectId],
  );
  const messageDirectives = useMessageDirectives(
    slotMessage,
    openDirectiveWorkspaceFile,
  );
  const markdown = (
    <MarkdownPreview
      allowHtml
      content={liveMarkdown}
      incrementalBlocks
      linkRouting={linkRouting}
      messageDirectives={messageDirectives}
      threadMentions={AUTHORED_MARKDOWN_THREAD_MENTIONS}
    />
  );

  return (
    <div
      className={cn(
        "group/message focus-visible:outline-2 focus-visible:outline-ring w-full text-sm md:text-base font-normal leading-relaxed text-foreground md:[&_[data-markdown-preview]]:text-base md:[&_[data-code-card]:last-child]:mb-0 max-md:pointer-coarse:[&_[data-code-card]:last-child]:mb-0",
        PROSE_COLUMN_INSET_CLASS,
      )}
      data-message-column="assistant"
      {...touchActions}
    >
      <SelectableMessageProse onSelect={onSelectProse}>
        <MessageCodeFences message={slotMessage} streaming={streaming}>
          {markdown}
        </MessageCodeFences>
      </SelectableMessageProse>
      <ConversationAttachments
        filePaths={attachmentItems.filePaths}
        fileDetails={attachmentItems.fileDetails}
        imageItems={attachmentItems.imageItems}
        projectId={projectId}
      />
      {showActions ? (
        <MessageActionBar
          timestamp={timestamp}
          alignment="start"
          mobileActionDisplay="inline"
          actions={actions}
          metadata={actionMetadata}
          footerAdornment={footerAdornment}
        />
      ) : null}
    </div>
  );
}

export function ConversationMessageContent(
  props: ConversationMessageContentProps,
) {
  const { attachments, projectId, resolveUserAttachmentImageSrc, text } = props;
  const attachmentItems = useMemo(
    () =>
      buildAttachmentItems({
        attachments,
        projectId,
        resolveUserAttachmentImageSrc,
      }),
    [attachments, projectId, resolveUserAttachmentImageSrc],
  );
  if (props.role === "user") {
    return (
      <UserConversationMessage
        actionMetadata={props.actionMetadata}
        attachmentItems={attachmentItems}
        actions={props.actions ?? NO_MESSAGE_ACTIONS}
        initiator={props.initiator}
        mentions={props.mentions}
        mobileActionDisplay={props.mobileActionDisplay ?? "overflow"}
        projectId={projectId}
        resolveMentionLink={props.resolveMentionLink}
        onTitleAction={props.onTitleAction}
        senderThreadId={props.senderThreadId}
        senderThreadProjectId={props.senderThreadProjectId ?? null}
        senderThreadTitle={props.senderThreadTitle}
        senderIsPluginSideChat={props.senderIsPluginSideChat}
        systemMessageKind={props.systemMessageKind}
        systemMessageSubject={props.systemMessageSubject}
        text={text}
        timestamp={props.timestamp}
        threadId={props.threadId}
        turnRequest={props.turnRequest}
      />
    );
  }

  return (
    <AssistantConversationMessage
      actionMetadata={props.actionMetadata}
      attachmentItems={attachmentItems}
      actions={props.actions ?? NO_MESSAGE_ACTIONS}
      id={props.id}
      onSelectProse={props.onSelectProse}
      projectId={projectId}
      showActions={props.showActions}
      mobileActionDisplay={props.mobileActionDisplay}
      streaming={props.streaming}
      footerAdornment={props.footerAdornment}
      text={text}
      timestamp={props.timestamp}
      threadId={props.threadId}
      turnId={props.turnId}
    />
  );
}
