import type { ChatViewClassNames } from "@blade-hq/agent-react/internal"

export const FACTORY_CHAT_CONTENT_WIDTH = "max-w-[var(--blade-chat-width,780px)]!"

export function factoryChatClassNames(isMobile: boolean): ChatViewClassNames {
  const sharedWidth: ChatViewClassNames = {
    messageListContent: FACTORY_CHAT_CONTENT_WIDTH,
    chatInputInner: FACTORY_CHAT_CONTENT_WIDTH,
  }

  if (!isMobile) {
    return {
      ...sharedWidth,
      chatInputRoot: "px-10!",
      queuePanelRoot: "[--blade-chat-queue-gutter:2.5rem]",
    }
  }

  return {
    ...sharedWidth,
    root: "chat-compact factory-chat-compact",
    messageListViewport: "px-2!",
    messageListInner: "gap-6",
    chatInputRoot: "mobile-input-compact px-2! pb-[env(safe-area-inset-bottom)]",
    queuePanelRoot: "[--blade-chat-queue-gutter:0.5rem]",
  }
}
