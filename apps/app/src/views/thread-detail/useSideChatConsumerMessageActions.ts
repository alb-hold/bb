import { useMemo } from "react";
import type { ThreadResponse } from "@bb/server-contract";
import { useCreateThreadQueuedMessage } from "@/hooks/mutations/thread-runtime-mutations";
import { collectThreadChatMessageActions } from "@/lib/plugin-message-actions";
import type { PluginMessageActionSlot } from "@/lib/plugin-slots";
import { SIDE_CHAT_PLUGIN_ID } from "@/lib/side-chat-plugin";

export function useSideChatConsumerMessageActions(
  thread: Pick<
    ThreadResponse,
    "id" | "originKind" | "originPluginId" | "parentThreadId" | "sourceThreadId"
  >,
): readonly PluginMessageActionSlot[] {
  const sendToSourceThread = useCreateThreadQueuedMessage();
  const isSideChatThread =
    thread.originKind === "fork" && thread.originPluginId === SIDE_CHAT_PLUGIN_ID;
  const sourceThreadId =
    thread.sourceThreadId ??
    (thread.originKind ? thread.parentThreadId : null);
  const { id: threadId } = thread;
  const { isPending, mutate } = sendToSourceThread;
  return useMemo(
    () =>
      isSideChatThread && sourceThreadId !== null
        ? collectThreadChatMessageActions({
            pluginId: SIDE_CHAT_PLUGIN_ID,
            retiredActions: undefined,
            actions: [
              {
                id: "send-to-main",
                title: "Send to main thread",
                icon: "ArrowTurnBackward",
                experimental_item: ({ message }) =>
                  message.role === "assistant"
                    ? {
                        label: "Send to main thread",
                        run: () => {
                          if (isPending) return;
                          mutate({
                            id: sourceThreadId,
                            input: [
                              { type: "text", text: message.text, mentions: [] },
                            ],
                            senderThreadId: threadId,
                          });
                        },
                      }
                    : null,
              },
            ],
          })
        : [],
    [isPending, isSideChatThread, mutate, sourceThreadId, threadId],
  );
}
