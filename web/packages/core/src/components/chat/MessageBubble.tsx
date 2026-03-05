import { ChevronRight } from "lucide-react"
import { useState } from "react"
import { Streamdown } from "streamdown"
import { cn } from "../../lib/utils"
import type { ChatMessage } from "../../schemas/message"
import { MessageActions } from "./MessageActions"
import { Shimmer } from "./Shimmer"
import { ToolCallBlock } from "./ToolCallBlock"

interface Props {
  message: ChatMessage
  isStreaming: boolean
  onAnswer?: (answer: string) => void
  sessionStatus?: string
}

export function MessageBubble({ message, isStreaming, onAnswer, sessionStatus }: Props) {
  const isUser = message.role === "user"
  const isError = message.role === "error"
  const isWaiting = sessionStatus === "waiting_for_input"
  const [reasoningOpen, setReasoningOpen] = useState(false)

  // Future-proof: support reasoning field when backend provides it
  const reasoning = (message as Record<string, unknown>).reasoning as string | undefined

  if (isError) {
    return (
      <div className="flex justify-center">
        <div className="max-w-[85%] rounded-lg border border-[hsl(var(--destructive)/0.4)] bg-[hsl(var(--destructive)/0.1)] px-4 py-2.5 text-sm text-[hsl(var(--destructive))]">
          {message.content}
        </div>
      </div>
    )
  }

  const trimmedContent = message.content.trim()
  const hasVisibleContent = !!(trimmedContent || isStreaming || reasoning)

  return (
    <div className="flex flex-col gap-2">
      {isUser ? (
        <div className="flex justify-end">
          <div className="max-w-[70%] rounded-2xl rounded-br-sm border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-sm leading-relaxed text-[hsl(var(--user-msg-fg))]">
            <span className="whitespace-pre-wrap">{message.content}</span>
          </div>
        </div>
      ) : hasVisibleContent ? (
        <div className="flex justify-start">
          <div className="max-w-[85%] group">
            {/* Reasoning collapsible */}
            {reasoning && (
              <div className="mb-2">
                <button
                  type="button"
                  onClick={() => setReasoningOpen(!reasoningOpen)}
                  className="flex items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
                >
                  <ChevronRight
                    size={12}
                    className={cn("transition-transform", reasoningOpen && "rotate-90")}
                  />
                  <span className="shimmer-text font-medium">Thinking</span>
                </button>
                {reasoningOpen && (
                  <div className="ml-2 mt-1 border-l-2 border-[hsl(var(--border))] pl-3 text-xs text-[hsl(var(--muted-foreground))]">
                    <Streamdown className="prose prose-sm dark:prose-invert max-w-none">
                      {reasoning}
                    </Streamdown>
                  </div>
                )}
              </div>
            )}
            {/* Message content */}
            <div className="rounded-2xl rounded-bl-sm border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-sm text-[hsl(var(--foreground))]">
              {trimmedContent ? (
                <Streamdown className="prose prose-sm dark:prose-invert max-w-none">
                  {message.content}
                </Streamdown>
              ) : null}
              {isStreaming &&
                (trimmedContent ? (
                  <span className="ml-0.5 inline-block h-[1em] w-[3px] animate-pulse rounded-sm bg-current opacity-60" />
                ) : (
                  <Shimmer>Thinking...</Shimmer>
                ))}
            </div>
            {/* Message actions (visible on hover) */}
            {!isStreaming && trimmedContent && (
              <MessageActions
                content={message.content}
                className="opacity-0 transition-opacity group-hover:opacity-100"
              />
            )}
          </div>
        </div>
      ) : null}
      {message.tool_calls?.map((tc) => (
        <ToolCallBlock key={tc.id} toolCall={tc} onAnswer={onAnswer} answered={!isWaiting} />
      ))}
    </div>
  )
}
