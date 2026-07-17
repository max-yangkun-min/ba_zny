import type { ChatViewClassNames } from "@blade-hq/agent-kit/chat"

export type ChatDensity = "default" | "compact"

const COMPACT_CHAT_CLASS_NAMES: ChatViewClassNames = {
  root:
    "blade-chat-compact [&_.ProseMirror]:text-[14px]! [&_.ProseMirror]:leading-6!",
  messageListContent: "max-w-[720px]!",
  messageListInner: "gap-[22px]!",
  chatInputRoot: "px-6! py-3!",
  chatInputInner: "max-w-[720px]",
  assistantText: "text-[14px]! leading-[1.75]!",
  skillStatusBarRoot: "text-[11px]",
}

export function getChatDensityClassNames(
  density: ChatDensity,
): ChatViewClassNames | undefined {
  return density === "compact" ? COMPACT_CHAT_CLASS_NAMES : undefined
}
