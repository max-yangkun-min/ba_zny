import { ChatInput as RichChatInput, type ChatInputProps } from "@blade-hq/agent-react/rich-input"
import { ComposerCatalogButtons } from "@/catalog/ComposerCatalogButtons"
import { useComposerPlacement } from "../hooks/use-composer-placement"
import { useSessionStore } from "../stores/session-store"

export function ChatInput(props: ChatInputProps) {
  const placement = useComposerPlacement()
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  return <RichChatInput {...props} catalogTools={(editor) => <ComposerCatalogButtons editor={editor} />} controlPlacement={props.controlPlacement ?? placement} sessionId={props.sessionId ?? activeSessionId ?? undefined} />
}

export type {
  ChatInputProps,
  ChatSendOptions,
  ComposerAttachment,
  EnsureSessionResult,
  FileComposerAttachment,
} from "@blade-hq/agent-react/rich-input"
