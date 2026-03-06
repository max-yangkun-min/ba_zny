import { useChat } from "../../hooks/use-chat"
import { useSessionStore } from "../../stores/session-store"
import { ChatInput } from "./ChatInput"
import { MessageList } from "./MessageList"

export function ChatView({ sessionId }: { sessionId: string }) {
  const { messages, isStreaming, streamingText, streamingReasoning, send, stop } =
    useChat(sessionId)
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  const sessionStatus = session?.status

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <MessageList
        messages={messages}
        streamingText={streamingText}
        streamingReasoning={streamingReasoning}
        isStreaming={isStreaming}
        onAnswer={send}
        sessionStatus={sessionStatus}
      />
      <ChatInput onSend={send} onStop={stop} isStreaming={isStreaming} />
    </div>
  )
}
