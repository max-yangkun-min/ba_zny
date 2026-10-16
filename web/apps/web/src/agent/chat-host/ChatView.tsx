import { ChatPanel, type ChatPanelProps } from "@blade-hq/agent-react/internal"
import { useCallback } from "react"
import { useAgentSession } from "../runtime/use-agent-session"
import { useSessionMode, useSessionStore } from "../stores/session-store"
import { ChatRuntimeEnvironment } from "./chat-environment"

export type ChatViewProps = Omit<ChatPanelProps, "mode" | "onToggleMode">

export function ChatView(props: ChatViewProps) {
  const { sessionId } = props
  useAgentSession(sessionId)
  const mode = useSessionMode(sessionId)
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )
  return (
    <ChatRuntimeEnvironment>
      <ChatPanel {...props} mode={mode} onToggleMode={toggleMode} />
    </ChatRuntimeEnvironment>
  )
}
