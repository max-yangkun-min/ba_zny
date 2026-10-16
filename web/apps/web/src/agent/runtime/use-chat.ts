import { useAgentSession } from "./use-agent-session"
import { useChatActions } from "./use-chat-actions"

export function useChat(sessionId: string) {
  const { state } = useAgentSession(sessionId)
  const actions = useChatActions(sessionId)
  return {
    ...actions,
    messages: state.messages,
    isStreaming: state.isStreaming,
    queue: state.queue,
  }
}
