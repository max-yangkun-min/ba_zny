import { ChevronDown, MessageSquare } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { ChatMessage } from "../../schemas/message"
import { MessageBubble } from "./MessageBubble"

interface Props {
  messages: ChatMessage[]
  streamingText: string
  streamingReasoning?: string
  isStreaming: boolean
  onAnswer?: (answer: string) => void
  sessionStatus?: string
}

export function MessageList({
  messages,
  streamingText,
  streamingReasoning,
  isStreaming,
  onAnswer,
  sessionStatus,
}: Props) {
  const bottomRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [showScrollBtn, setShowScrollBtn] = useState(false)
  const isNearBottomRef = useRef(true)

  const checkScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
    isNearBottomRef.current = nearBottom
    setShowScrollBtn(!nearBottom)
  }, [])

  // Reset scroll state when the message source changes (e.g. session switch)
  // so that a stale "scrolled-up" flag from another session doesn't suppress auto-scroll.
  const prevMsgsRef = useRef(messages)
  useEffect(() => {
    if (prevMsgsRef.current !== messages) {
      isNearBottomRef.current = true
      setShowScrollBtn(false)
      prevMsgsRef.current = messages
    }
  }, [messages])

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on content changes
  useEffect(() => {
    if (isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "instant" : "smooth" })
    }
  }, [messages, streamingText, isStreaming])

  const scrollToBottom = () => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" })
    setShowScrollBtn(false)
  }

  const visibleMessages = messages.filter((msg) => msg.role !== "tool")

  return (
    <div
      ref={containerRef}
      onScroll={checkScroll}
      className="relative min-h-0 flex-1 overflow-y-auto px-4 py-6"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-8">
        {visibleMessages.length === 0 && !isStreaming ? (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))]">
            <MessageSquare size={40} strokeWidth={1.5} />
            <span className="text-base font-medium">Start a conversation</span>
            <span className="text-sm opacity-60">Type a message below to begin chatting</span>
          </div>
        ) : (
          <>
            {visibleMessages.map((msg, i) => (
              <div key={i} className="msg-animate">
                <MessageBubble
                  message={msg}
                  isStreaming={false}
                  onAnswer={onAnswer}
                  sessionStatus={sessionStatus}
                />
              </div>
            ))}
            {isStreaming && (
              <MessageBubble
                message={{
                  role: "assistant",
                  content: streamingText,
                  ...(streamingReasoning ? { reasoning: streamingReasoning } : {}),
                }}
                isStreaming={true}
              />
            )}
          </>
        )}
        <div ref={bottomRef} />
      </div>
      {showScrollBtn && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <ChevronDown size={14} />
          <span>Scroll to bottom</span>
        </button>
      )}
    </div>
  )
}
