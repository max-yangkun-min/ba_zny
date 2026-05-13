import { BookOpen, ChevronRight } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { getSocket } from "../../api/socket"
import { getFileParts, getImageParts } from "../../lib/chat"
import { isUiMeta } from "../../lib/ui-meta"
import { cn } from "../../lib/utils"
import { MEMORIES_ROUTE } from "../../routes"
import type { ChatMessage, MemoryRefInfo } from "../../schemas/message"
import { useCardState } from "../../hooks/use-card-state"
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
  ThinkingBadge,
} from "../ai-elements/reasoning"
import { CardContext, type CardContextValue } from "../card/CardContext"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { AgentLoopBlock } from "./AgentLoopBlock"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { MessageFileAttachmentList } from "./MessageFileAttachmentList"
import { ResourceIframe } from "./ResourceIframe"
import { ToolCallBlock } from "./ToolCallBlock"
import {
  type ToolSummaryTag,
  countSuccessfulToolCalls,
  formatToolName,
  formatToolCallCount,
  getCollapsedTurnSegments,
  isSuccessfulToolCall,
  summarizeToolCalls,
} from "./display-utils"

interface Props {
  turnKey: string
  sessionId: string
  messages: ChatMessage[]
  isStreaming?: boolean
  isLastTurn?: boolean
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  level?: 1 | 2
  forceExpanded?: boolean
}

function hasRenderableMessageContent(message: ChatMessage, isStreaming: boolean) {
  if (message.reasoning || (message.tool_calls?.length ?? 0) > 0) {
    return true
  }

  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const text =
    typeof message.content === "string"
      ? message.content.trim()
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
          .trim()

  if (text || imageParts.length > 0 || fileParts.length > 0 || isStreaming) {
    return true
  }

  return (
    message.blocks?.some(
      (block) =>
        block.type === "tool_ui" &&
        block.tool_call_id &&
        isUiMeta(block.content) &&
        block.content.target === "inline",
    ) ?? false
  )
}

function getMessageText(message: ChatMessage) {
  return typeof message.content === "string"
    ? message.content.trim()
    : message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
        .trim()
}

export function AssistantTurnBlock({
  turnKey,
  sessionId,
  messages: rawMessages,
  isStreaming = false,
  isLastTurn = false,
  askAnswers,
  onAnswer,
  sessionStatus,
  level = 1,
  forceExpanded = false,
}: Props) {
  const messages = Array.isArray(rawMessages) ? rawMessages : []
  const allToolCalls = messages.flatMap((message) => message.tool_calls ?? [])
  const hasErrorTool = allToolCalls.some(
    (toolCall) => toolCall.status === "error" || toolCall.status === "cancelled",
  )
  const hasQuestionTool = allToolCalls.some(
    (toolCall) =>
      formatToolName(toolCall.name) === "AskUserQuestion" &&
      toolCall.status === "awaiting_answer",
  )
  const initialExpanded =
    forceExpanded ||
    hasErrorTool ||
    hasQuestionTool ||
    isStreaming ||
    (isLastTurn && sessionStatus === "waiting_for_input") ||
    isLastTurn
  const [storedExpanded, setStoredExpanded] = useCardState(
    `turn-expanded:${turnKey}`,
    initialExpanded,
  )
  const [hasStoredPreference, setHasStoredPreference] = useCardState(
    `turn-expanded-pref:${turnKey}`,
    false,
  )
  const expanded = isStreaming ? true : storedExpanded
  const collapsedSegments = useMemo(() => getCollapsedTurnSegments(messages), [messages])
  const summaryToolCalls = allToolCalls.filter(isSuccessfulToolCall)
  const summaryDisplayToolCalls = useMemo(
    () =>
      summaryToolCalls.filter((toolCall) => {
        const name = formatToolName(toolCall.name)
        return name !== "Agent" && name !== "FinishTask"
      }),
    [summaryToolCalls],
  )
  const summaryTags = summarizeToolCalls(summaryDisplayToolCalls)
  const summaryDurationMs = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (typeof message?.duration_ms === "number" && message.duration_ms > 0) {
        return message.duration_ms
      }
    }
    return null
  }, [messages])
  const hasInterruptedState = messages.some((message) => message.status === "interrupted")
  const countLabel =
    summaryDisplayToolCalls.length > 0
      ? formatToolCallCount(countSuccessfulToolCalls(summaryDisplayToolCalls))
      : "未调用工具"

  const memoryRefs = Array.isArray(messages[0]?.memory_refs) ? messages[0].memory_refs : []

  useEffect(() => {
    if (isStreaming || hasStoredPreference || storedExpanded === initialExpanded) {
      return
    }
    setStoredExpanded(initialExpanded)
  }, [hasStoredPreference, initialExpanded, isStreaming, setStoredExpanded, storedExpanded])

  const toggleExpanded = useCallback(() => {
    if (isStreaming) {
      return
    }
    setHasStoredPreference(true)
    setStoredExpanded((value) => !value)
  }, [isStreaming, setHasStoredPreference, setStoredExpanded])

  if (!expanded) {
    return (
      <div className={cn("flex flex-col gap-3", level === 2 && "gap-2.5")}>
        {collapsedSegments.summaryMessages.length > 0 ? (
          <TurnSummaryRow
            countLabel={countLabel}
            durationMs={summaryDurationMs}
            interrupted={hasInterruptedState}
            summary=""
            tags={summaryTags}
            level={level}
            onToggle={toggleExpanded}
          />
        ) : null}
        <AssistantMessages
          messages={collapsedSegments.visibleMessages}
          isStreaming={false}
          sessionId={sessionId}
          askAnswers={askAnswers}
          onAnswer={onAnswer}
          sessionStatus={sessionStatus}
          level={level}
          showToolDetails={false}
        />
      </div>
    )
  }

  return (
    <div className={cn("flex flex-col gap-3", level === 2 && "gap-2.5")}>
      {memoryRefs.length > 0 && (
        <MemoryRefsHint refs={memoryRefs} />
      )}
      {hasInterruptedState && (
        <div className="ml-4 w-fit rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
          已中断
        </div>
      )}
      <AssistantMessages
        messages={messages}
        isStreaming={isStreaming}
        sessionId={sessionId}
        askAnswers={askAnswers}
        onAnswer={onAnswer}
        sessionStatus={sessionStatus}
        level={level}
        showToolDetails
      />

      {!isStreaming && (
        <DetailToggleButton expanded={expanded} level={level} onToggle={toggleExpanded} />
      )}
    </div>
  )
}

function AssistantMessages({
  messages,
  isStreaming,
  sessionId,
  askAnswers,
  onAnswer,
  sessionStatus,
  level,
  showToolDetails,
}: {
  messages: ChatMessage[]
  isStreaming: boolean
  sessionId: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  level: 1 | 2
  showToolDetails: boolean
}) {
  return messages.map((message, index) =>
    hasRenderableMessageContent(message, isStreaming && index === messages.length - 1)
      ? (() => {
          const isStreamingLastMessage = isStreaming && index === messages.length - 1
          const hasText = !!getMessageText(message)
          const reasoning = message.reasoning
          const hasReasoning = !!reasoning
          const hasAttachments =
            getImageParts(message.content).length > 0 || getFileParts(message.content).length > 0
          const toolCalls = message.tool_calls ?? []
          const hasToolCalls = toolCalls.length > 0
          const firstToolCallId = toolCalls[0]?.id
          const toolReasoning =
            hasReasoning && !hasText && !hasAttachments && hasToolCalls && !isStreamingLastMessage
              ? reasoning
              : undefined
          const contentReasoning =
            hasReasoning && !isStreamingLastMessage && (hasText || hasAttachments || !hasToolCalls)
              ? reasoning
              : undefined

          return (
            <div
              key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
              className="flex flex-col gap-3"
            >
              {hasReasoning && isStreamingLastMessage && (
                <Reasoning isStreaming={isStreamingLastMessage}>
                  <ReasoningTrigger />
                  <ReasoningContent>{reasoning}</ReasoningContent>
                </Reasoning>
              )}
              <AssistantMessageContent
                message={message}
                isStreaming={isStreamingLastMessage}
                sessionId={sessionId}
                reasoning={contentReasoning}
              />

              {hasToolCalls && showToolDetails && (
                <div className="flex flex-col gap-2">
                  {toolCalls.map((toolCall) =>
                    formatToolName(toolCall.name) === "Agent" ? (
                      <AgentLoopBlock
                        key={toolCall.id}
                        toolCall={toolCall}
                        sessionId={sessionId}
                        reasoning={toolCall.id === firstToolCallId ? toolReasoning : undefined}
                      />
                    ) : (
                      <ToolCallBlock
                        key={toolCall.id}
                        toolCall={toolCall}
                        answerData={askAnswers?.[toolCall.id]}
                        onAnswer={onAnswer}
                        answered={sessionStatus !== "waiting_for_input"}
                        sessionId={sessionId}
                        sessionStatus={sessionStatus}
                        level={level}
                        turnBlocks={message.blocks}
                        reasoning={toolCall.id === firstToolCallId ? toolReasoning : undefined}
                      />
                    ),
                  )}
                </div>
              )}
              {showToolDetails && message.blocks?.some((block) => block.type === "tool_ui") ? (
                <div className="flex flex-col gap-2">
                  {message.blocks.map((block, index) =>
                    block.type === "tool_ui" &&
                    block.tool_call_id &&
                    isUiMeta(block.content) &&
                    block.content.target === "inline" ? (
                      <div key={`${block.tool_call_id}-${index}`} className="ml-4">
                        <ResourceIframe ui={block.content} sessionId={sessionId} />
                      </div>
                    ) : null,
                  )}
                </div>
              ) : null}
            </div>
          )
        })()
      : null,
  )
}

function AssistantMessageContent({
  message,
  isStreaming,
  sessionId,
  reasoning,
}: {
  message: ChatMessage
  isStreaming: boolean
  sessionId: string
  reasoning?: string
}) {
  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const text =
    typeof message.content === "string"
      ? message.content.trim()
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
          .trim()

  if (!text && imageParts.length === 0 && fileParts.length === 0 && !isStreaming && !reasoning) {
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
      <MessageFileAttachmentList files={fileParts} />
      {text ? (
        <AssistantText
          text={text}
          sessionId={sessionId}
          messageId={message.entry_id}
          reasoning={reasoning}
        />
      ) : null}
      {!text && isStreaming && (
        <span className="text-sm text-[hsl(var(--muted-foreground))]">正在生成...</span>
      )}
      {!text && reasoning ? <ThinkingBadge reasoning={reasoning} variant="block" /> : null}
    </div>
  )
}

function AssistantText({
  text,
  sessionId,
  messageId,
  reasoning,
}: {
  text: string
  sessionId: string
  messageId?: string
  reasoning?: string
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
          mode="streaming"
          sessionId={sessionId}
          className="prose prose-sm prose-invert inline max-w-none [&_li>p]:inline [&_p]:mb-3 [&_p:last-child]:mb-0 [&_p:last-child]:inline"
          controls={{ code: true }}
        >
          {text}
        </MarkdownContent>
      </CardContext.Provider>
      {reasoning ? <ThinkingBadge reasoning={reasoning} /> : null}
    </div>
  )
}

function formatDuration(durationMs: number) {
  const totalSeconds = Math.floor(durationMs / 1000)

  if (totalSeconds < 1) {
    return `${durationMs} ms`
  }
  if (totalSeconds < 60) {
    return `${totalSeconds} 秒`
  }

  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60

  if (minutes < 60) {
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
  }

  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  return remainingMinutes > 0 ? `${hours} 小时 ${remainingMinutes} 分` : `${hours} 小时`
}

function TurnSummaryRow({
  countLabel,
  durationMs,
  interrupted,
  summary,
  tags,
  level,
  onToggle,
}: {
  countLabel: string
  durationMs: number | null
  interrupted: boolean
  summary: string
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
        "border-l-[hsl(var(--primary))]",
        indentClass,
      )}
    >
      <ChevronRight size={11} className="transition-transform" />
      <span className="font-mono">{countLabel}</span>
      {durationMs != null ? (
        <span className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-0.5 font-mono text-[10px] text-[hsl(var(--foreground))]">
          {formatDuration(durationMs)}
        </span>
      ) : null}
      {interrupted ? (
        <span className="rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] text-amber-200">
          已中断
        </span>
      ) : null}
      {tags.map((tag) => (
        <span
          key={tag.key}
          className={cn(
            "inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[10px]",
            tag.tone === "blue"
              ? "border-blue-500/30 bg-blue-500/10 text-blue-200"
              : "border-[hsl(var(--primary)/0.25)] bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))]",
          )}
        >
          {tag.label}
        </span>
      ))}
      {summary ? (
        <span className="basis-full min-w-0 truncate text-[hsl(var(--foreground))]">
          {summary}
        </span>
      ) : null}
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

function MemoryRefsHint({ refs: rawRefs }: { refs: MemoryRefInfo[] }) {
  const refs = Array.isArray(rawRefs) ? rawRefs : []
  const [expanded, setExpanded] = useState(false)
  const hasSkill = refs.some((r) => r.skill_name)
  const label = hasSkill ? "参考了该技能的历史经验" : "参考了历史经验"

  return (
    <div className="ml-4">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="inline-flex items-center gap-1.5 rounded-md border border-violet-500/20 bg-violet-500/5 px-2.5 py-1 text-[11px] text-violet-300 transition-colors hover:bg-violet-500/10"
      >
        <BookOpen size={12} />
        <span>{label}（{refs.length}）</span>
        <ChevronRight
          size={10}
          className={cn("transition-transform", expanded && "rotate-90")}
        />
      </button>
      {expanded && (
        <div className="mt-1.5 flex flex-col gap-1 rounded-md border border-violet-500/10 bg-violet-500/5 px-3 py-2">
          {refs.map((ref) => (
            <div key={ref.id} className="flex items-start gap-2 text-[11px] text-violet-200/80">
              <span className="mt-0.5 shrink-0 text-violet-400">•</span>
              <span className="line-clamp-1">{ref.content_preview}</span>
              {ref.skill_name && (
                <span className="ml-auto shrink-0 rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-300">
                  {ref.skill_name}
                </span>
              )}
            </div>
          ))}
          <a
            href={MEMORIES_ROUTE}
            className="mt-1 self-start text-[10px] text-violet-400 transition-colors hover:text-violet-300"
          >
            查看全部经验 →
          </a>
        </div>
      )}
    </div>
  )
}
