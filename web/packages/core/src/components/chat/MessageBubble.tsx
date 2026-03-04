import { cn } from "../../lib/utils"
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
  const isWaiting = sessionStatus === "waiting_for_input"

  return (
    <div className={cn("flex flex-col gap-2", isUser && "items-end")}>
      <div
        className={cn(
          "max-w-[85%] rounded-lg px-4 py-2.5 text-sm",
          isUser
            ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
            : "bg-[hsl(var(--muted))]",
        )}
      >
        {/* TODO: Replace with <Streamdown> once streamdown is installed and working */}
        <div className="prose prose-sm dark:prose-invert max-w-none whitespace-pre-wrap">
          {message.content}
          {isStreaming && (
            <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-current" />
          )}
        </div>
      </div>
      {message.tool_calls?.map((tc) => (
        <ToolCallBlock key={tc.id} toolCall={tc} onAnswer={onAnswer} answered={!isWaiting} />
      ))}
    </div>
  )
}
