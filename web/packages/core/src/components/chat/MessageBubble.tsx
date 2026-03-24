import { ChevronRight } from "lucide-react"
import { useState } from "react"
import { Streamdown } from "streamdown"
import { getImageParts, getTextContent } from "../../lib/chat"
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
  const [toolsOpen, setToolsOpen] = useState(
    isStreaming || !message.tool_calls?.length
      ? true
      : !(sessionStatus === "completed" || sessionStatus === "interrupted"),
  )

  const reasoning = message.reasoning
  const textContent = getTextContent(message.content)
  const imageParts = getImageParts(message.content)

  if (isError) {
    return (
      <div className="flex justify-center">
        <div className="max-w-[85%] rounded-lg border border-[hsl(var(--destructive)/0.4)] bg-[hsl(var(--destructive)/0.1)] px-4 py-2.5 text-sm text-[hsl(var(--destructive))]">
          {textContent}
        </div>
      </div>
    )
  }

  const trimmedContent = textContent.trim()
  const hasTextOrImages = !!(trimmedContent || imageParts.length > 0)
  const hasVisibleContent = !!(hasTextOrImages || isStreaming || reasoning)

  return (
    <div className="flex flex-col gap-2">
      {isUser ? (
        <div className="flex justify-end">
          <div className="max-w-[70%] rounded-2xl rounded-br-sm border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-sm leading-relaxed text-[hsl(var(--user-msg-fg))]">
            {imageParts.length > 0 && (
              <div className="mb-3 grid gap-2">
                {imageParts.map((part) => (
                  <img
                    key={part.image_url.url}
                    src={part.image_url.url}
                    alt="用户上传的图片"
                    className="max-h-64 rounded-xl border border-[hsl(var(--user-msg-border))] object-cover"
                  />
                ))}
              </div>
            )}
            {trimmedContent && <span className="whitespace-pre-wrap">{textContent}</span>}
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
                  <span className={isStreaming ? "shimmer-text font-medium" : "font-medium"}>
                    {isStreaming ? "思考中" : "已深度思考"}
                  </span>
                </button>
                {reasoningOpen && (
                  <div className="ml-2 mt-1 border-l-2 border-[hsl(var(--border))] pl-3 text-xs text-[hsl(var(--muted-foreground))]">
                    <Streamdown
                      className="prose prose-sm prose-invert max-w-none [&_li>p]:inline"
                      controls={{ code: true }}
                    >
                      {reasoning}
                    </Streamdown>
                  </div>
                )}
              </div>
            )}
            {/* Message content — only render bubble when there's text/images or still streaming */}
            {(hasTextOrImages || isStreaming) && (
              <div className="rounded-2xl rounded-bl-sm border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-sm text-[hsl(var(--foreground))]">
                {imageParts.length > 0 && (
                  <div className="mb-3 grid gap-2">
                    {imageParts.map((part) => (
                      <img
                        key={part.image_url.url}
                        src={part.image_url.url}
                        alt="消息附件"
                        className="max-h-72 rounded-xl border border-[hsl(var(--border))] object-cover"
                      />
                    ))}
                  </div>
                )}
                {trimmedContent ? (
                  <Streamdown
                    className="prose prose-sm prose-invert max-w-none [&_li>p]:inline"
                    controls={{ code: true }}
                  >
                    {textContent}
                  </Streamdown>
                ) : null}
                {isStreaming &&
                  (trimmedContent ? (
                    <span className="ml-0.5 inline-block h-[1em] w-[3px] animate-pulse rounded-sm bg-current opacity-60" />
                  ) : (
                    <Shimmer>思考中...</Shimmer>
                  ))}
              </div>
            )}
            {/* Message actions (visible on hover) */}
            {!isStreaming && trimmedContent && (
              <MessageActions
                content={textContent}
                className="opacity-0 transition-opacity group-hover:opacity-100"
              />
            )}
          </div>
        </div>
      ) : null}
      {message.tool_calls && message.tool_calls.length > 0 && (
        <div className="ml-4 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.55)]">
          <button
            type="button"
            onClick={() => setToolsOpen((value) => !value)}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            <ChevronRight
              size={12}
              className={cn("transition-transform", toolsOpen && "rotate-90")}
            />
            <span className="font-medium text-[hsl(var(--foreground))]">执行步骤</span>
            <span>{message.tool_calls.length} 次调用</span>
            <span className="truncate">
              {message.tool_calls
                .map((toolCall) => toolCall.name)
                .slice(0, 3)
                .join(" · ")}
            </span>
          </button>
          {toolsOpen && (
            <div className="border-t border-[hsl(var(--border))] px-3 py-3">
              <div className="flex flex-col gap-2">
                {message.tool_calls.map((tc) => (
                  <ToolCallBlock
                    key={tc.id}
                    toolCall={tc}
                    onAnswer={onAnswer}
                    answered={!isWaiting}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
