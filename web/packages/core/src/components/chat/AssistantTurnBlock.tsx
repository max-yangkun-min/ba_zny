import { ChevronRight } from "lucide-react"
import { useCallback, useMemo, useState } from "react"
import { getSocket } from "../../api/socket"
import { getImageParts } from "../../lib/chat"
import { cn } from "../../lib/utils"
import type { ChatMessage } from "../../schemas/message"
import { CardContext, type CardContextValue } from "../card/CardContext"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { AgentLoopBlock } from "./AgentLoopBlock"
import { ToolCallBlock } from "./ToolCallBlock"
import {
  type ToolSummaryTag,
  countSuccessfulToolCalls,
  formatToolCallCount,
  getCollapsedTurnSegments,
  isSuccessfulToolCall,
  summarizeToolCalls,
} from "./display-utils"

interface Props {
  sessionId: string
  messages: ChatMessage[]
  isStreaming?: boolean
  onAnswer?: (answer: string) => void
  sessionStatus?: string
  level?: 1 | 2
  forceExpanded?: boolean
}

export function AssistantTurnBlock({
  sessionId,
  messages,
  isStreaming = false,
  onAnswer,
  sessionStatus,
  level = 1,
  forceExpanded = false,
}: Props) {
  const allToolCalls = messages.flatMap((message) => message.tool_calls ?? [])
  const hasErrorTool = allToolCalls.some(
    (toolCall) => toolCall.status === "error" || toolCall.status === "cancelled",
  )
  const hasQuestionTool = allToolCalls.some((toolCall) => toolCall.name === "AskUserQuestion")
  const autoExpanded =
    forceExpanded || hasErrorTool || hasQuestionTool || sessionStatus === "waiting_for_input"
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null)
  const expanded = manualExpanded ?? autoExpanded
  const { anchorIndex, summaryMessages, visibleMessages } = getCollapsedTurnSegments(messages)
  const summaryToolCalls = summaryMessages
    .flatMap((message) => message.tool_calls ?? [])
    .filter(isSuccessfulToolCall)
  const summaryTags = summarizeToolCalls(summaryToolCalls)
  const hasSummaryRow = summaryToolCalls.length > 0
  const hiddenByAnchor = anchorIndex > 0
  const messagesToRender = expanded ? messages : visibleMessages

  return (
    <div className={cn("flex flex-col gap-3", level === 2 && "gap-2.5")}>
      {!expanded && hasSummaryRow && (
        <ToolSummaryRow
          count={countSuccessfulToolCalls(summaryToolCalls)}
          tags={summaryTags}
          level={level}
          onToggle={() => setManualExpanded(true)}
        />
      )}

      {hiddenByAnchor && (!hasSummaryRow || expanded) && (
        <DetailToggleButton
          expanded={expanded}
          level={level}
          onToggle={() => setManualExpanded(!expanded)}
        />
      )}

      {messagesToRender.map((message, index) => (
        <div
          key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
          className="flex flex-col gap-3"
        >
          {message.reasoning && <ReasoningDisclosure reasoning={message.reasoning} />}
          <AssistantMessageContent
            message={message}
            isStreaming={isStreaming && index === messagesToRender.length - 1}
            sessionId={sessionId}
          />

          {message.tool_calls && message.tool_calls.length > 0 && (
            <div className="flex flex-col gap-2">
              {message.tool_calls.map((toolCall) =>
                toolCall.name === "Agent" ? (
                  <AgentLoopBlock key={toolCall.id} toolCall={toolCall} sessionId={sessionId} />
                ) : (
                  <ToolCallBlock
                    key={toolCall.id}
                    toolCall={toolCall}
                    onAnswer={onAnswer}
                    answered={sessionStatus !== "waiting_for_input"}
                    sessionId={sessionId}
                    level={level}
                  />
                ),
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function AssistantMessageContent({
  message,
  isStreaming,
  sessionId,
}: {
  message: ChatMessage
  isStreaming: boolean
  sessionId: string
}) {
  const imageParts = getImageParts(message.content)
  const text =
    typeof message.content === "string"
      ? message.content.trim()
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
          .trim()

  if (!text && imageParts.length === 0 && !isStreaming) {
    return null
  }

  return (
    <div className="flex flex-col gap-3">
      {imageParts.length > 0 && (
        <div className="grid gap-2">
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
      {text ? (
        <AssistantText
          text={text}
          isStreaming={isStreaming}
          sessionId={sessionId}
          messageId={message.entry_id}
        />
      ) : null}
      {!text && isStreaming && (
        <span className="text-sm text-[hsl(var(--muted-foreground))]">正在生成...</span>
      )}
    </div>
  )
}

function AssistantText({
  text,
  isStreaming,
  sessionId,
  messageId,
}: {
  text: string
  isStreaming: boolean
  sessionId: string
  messageId?: string
}) {
  const sendMessage = useCallback(
    async (content: string) => {
      getSocket().send(sessionId, content)
    },
    [sessionId],
  )

  const cardCtx = useMemo<CardContextValue>(
    () => ({ sessionId, messageId, sendMessage }),
    [sessionId, messageId, sendMessage],
  )

  return (
    <div className="text-[15px] leading-8 text-[hsl(var(--foreground))]">
      <CardContext.Provider value={cardCtx}>
        <MarkdownContent
          className="prose prose-sm prose-invert max-w-none [&_li>p]:inline [&_p]:mb-3 [&_p:last-child]:mb-0"
          controls={{ code: true }}
        >
          {text}
        </MarkdownContent>
      </CardContext.Provider>
      {isStreaming && (
        <span className="ml-0.5 inline-block h-[1em] w-[3px] animate-pulse rounded-sm bg-current opacity-60" />
      )}
    </div>
  )
}

function ReasoningDisclosure({ reasoning }: { reasoning: string }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="inline-flex w-fit items-center gap-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <ChevronRight size={11} className={cn("transition-transform", open && "rotate-90")} />
        <span>已深度思考</span>
      </button>
      {open && (
        <div className="ml-4 border-l border-[hsl(var(--border))] pl-3 text-xs text-[hsl(var(--muted-foreground))]">
          <MarkdownContent
            className="prose prose-sm prose-invert max-w-none [&_li>p]:inline [&_p]:mb-3 [&_p:last-child]:mb-0"
            controls={{ code: true }}
          >
            {reasoning}
          </MarkdownContent>
        </div>
      )}
    </div>
  )
}

function ToolSummaryRow({
  count,
  tags,
  level,
  onToggle,
}: {
  count: number
  tags: ToolSummaryTag[]
  level: 1 | 2
  onToggle: () => void
}) {
  const indentClass = level === 2 ? "ml-3 border-l-[2px]" : "ml-4 border-l-[3px]"

  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        "flex w-full flex-wrap items-center gap-2 px-4 py-2 text-left text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-white/3",
        "border-l-emerald-500",
        indentClass,
      )}
    >
      <ChevronRight size={11} className="transition-transform" />
      <span className="font-mono">{formatToolCallCount(count)}</span>
      {tags.map((tag) => (
        <span
          key={tag.key}
          className={cn(
            "inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[10px]",
            tag.tone === "blue"
              ? "border-blue-500/30 bg-blue-500/10 text-blue-200"
              : "border-emerald-500/25 bg-emerald-500/10 text-emerald-200",
          )}
        >
          {tag.label}
        </span>
      ))}
    </button>
  )
}

function DetailToggleButton({
  expanded,
  level,
  onToggle,
}: {
  expanded: boolean
  level: 1 | 2
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        "inline-flex w-fit items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]",
        level === 2 ? "ml-8" : "ml-4",
      )}
    >
      <ChevronRight size={11} className={cn("transition-transform", expanded && "rotate-90")} />
      {expanded ? "收起本轮详情" : "展开本轮详情"}
    </button>
  )
}
