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
