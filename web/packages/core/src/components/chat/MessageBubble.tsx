import { Streamdown } from "streamdown"
import type { ChatMessage } from "../../schemas/message"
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

  if (isError) {
    return (
      <div className="flex justify-center">
        <div className="max-w-[85%] rounded-lg border border-[hsl(var(--destructive)/0.4)] bg-[hsl(var(--destructive)/0.1)] px-4 py-2.5 text-sm text-[hsl(var(--destructive))]">
          {message.content}
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <div className={isUser ? "flex justify-end" : "flex justify-start"}>
        {isUser ? (
          <div className="max-w-[70%] rounded-2xl rounded-br-sm border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-sm leading-relaxed text-[hsl(var(--user-msg-fg))]">
            <span className="whitespace-pre-wrap">{message.content}</span>
          </div>
        ) : message.content || isStreaming ? (
          <div className="max-w-[85%] rounded-2xl rounded-bl-sm border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-sm text-[hsl(var(--foreground))]">
            <Streamdown className="prose prose-sm dark:prose-invert max-w-none">
              {message.content}
            </Streamdown>
            {isStreaming && (
              <span className="ml-0.5 inline-block h-[1em] w-[3px] animate-pulse rounded-sm bg-current opacity-60" />
            )}
          </div>
        ) : null}
      </div>
      {message.tool_calls?.map((tc) => (
        <ToolCallBlock key={tc.id} toolCall={tc} onAnswer={onAnswer} answered={!isWaiting} />
      ))}
    </div>
  )
}
