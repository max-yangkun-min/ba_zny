import type { ChatViewClassNames } from "@/agent/components/chat/customization"

export const FACTORY_CHAT_CONTENT_WIDTH = "max-w-[748px]!"

export function factoryChatClassNames(isMobile: boolean): ChatViewClassNames {
  const sharedWidth: ChatViewClassNames = {
    messageListContent: FACTORY_CHAT_CONTENT_WIDTH,
    chatInputInner: FACTORY_CHAT_CONTENT_WIDTH,
  }

  if (!isMobile) {
    return {
      ...sharedWidth,
      chatInputRoot: "px-10!",
      // 队列面板跟着同一个 40px，否则它比输入框窄一圈，接缝上露出输入框的边。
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
