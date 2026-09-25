/**
 * 聊天面板之外单独用的富输入（软件工厂首页、方案布局里的 `kit.ChatInput`）：没传会话时沿用当前
 * 打开的会话。内置 Web 的富输入能力在应用根部提供（chat-host/input-services）。
 */
import { ChatInput as RichChatInput, type ChatInputProps } from "@blade-hq/agent-react/rich-input"
import { useSessionStore } from "../stores/session-store"

export function ChatInput(props: ChatInputProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  return <RichChatInput {...props} sessionId={props.sessionId ?? activeSessionId ?? undefined} />
}

export type {
  ChatInputProps,
  ChatSendOptions,
  ComposerAttachment,
  EnsureSessionResult,
  FileComposerAttachment,
} from "@blade-hq/agent-react/rich-input"
