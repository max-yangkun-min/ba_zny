import { useEffect, useRef } from "react"
import type { ChatMessage } from "../../schemas/message"
import { MessageBubble } from "./MessageBubble"

interface Props {
  messages: ChatMessage[]
  streamingText: string
  isStreaming: boolean
  onAnswer?: (answer: string) => void
  sessionStatus?: string
}

export function MessageList({
  messages,
  streamingText,
  isStreaming,
  onAnswer,
  sessionStatus,
}: Props) {
  const bottomRef = useRef<HTMLDivElement>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on content changes
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "instant" : "smooth" })
  }, [messages, streamingText, isStreaming])

  return (
    <div className="flex-1 overflow-y-auto px-4 py-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        {messages.map((msg, i) => (
          <MessageBubble
            key={i}
            message={msg}
            isStreaming={false}
            onAnswer={onAnswer}
            sessionStatus={sessionStatus}
          />
        ))}
        {isStreaming && streamingText && (
          <MessageBubble
            message={{ role: "assistant", content: streamingText }}
            isStreaming={true}
          />
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  )
}
