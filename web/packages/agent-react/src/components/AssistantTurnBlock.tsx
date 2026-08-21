import type { AskUserAnswerData, ChatMessage } from "@blade-hq/agent-client"
import { getTextContent, normalizeMessageContent } from "@blade-hq/agent-client"
import { Bot, Brain, ChevronDown, ChevronRight } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { cn } from "../lib/utils"
import { AgentLoopBlock } from "./AgentLoopBlock"
import { MarkdownContent } from "./MarkdownContent"
import { Shimmer } from "./Shimmer"
import { ToolCallBlock, type ToolCallRenderer } from "./ToolCallBlock"
import { formatToolName } from "./display-utils"

interface Props {
  messages: ChatMessage[]
  /** 当前助手轮次的稳定标识；用于隔离每轮的展开记忆。 */
  turnKey?: string
  isStreaming?: boolean
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  toolCallRenderer?: ToolCallRenderer
  /** 会话 id；传给 Markdown 渲染的统一上下文。 */
  sessionId?: string
}

export type TurnDisplayMode = "compact" | "detail"

const turnDisplayModeMemory = new Map<string, TurnDisplayMode>()

/** 思考折叠块：折叠状态归组件自身，不依赖全局 store。 */
function ThinkingBlock({ reasoning, isStreaming }: { reasoning: string; isStreaming: boolean }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="blade-chat-thinking ml-4 text-sm">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <Brain size={12} className="shrink-0" />
        {isStreaming ? <Shimmer className="text-xs">正在思考</Shimmer> : <span>思考过程</span>}
        <span className="text-[hsl(var(--muted-foreground))]/70">
          · {new Intl.NumberFormat("zh-CN").format(reasoning.length)} 字
        </span>
        <ChevronDown
          size={12}
          className={cn("shrink-0 transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="mt-1.5 whitespace-pre-wrap border-l-2 border-[hsl(var(--border))] pl-3 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
          {reasoning}
        </div>
      )}
    </div>
  )
}

function getMessageText(message: ChatMessage): string {
  return getTextContent(normalizeMessageContent(message.content)).trim()
}

function getLastTextMessage(messages: readonly ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (getMessageText(messages[index])) return messages[index]
  }
  return null
}

function findLatestReasoningMessageIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].reasoning) return index
  }
  return -1
}

// 与 apps/web 的同名函数保持一致：运行中也允许用户真实收起执行过程。
export function resolveTurnDisplayMode({
  isStreaming: _isStreaming,
  displayMode,
}: {
  isStreaming: boolean
  displayMode: TurnDisplayMode
}): TurnDisplayMode {
  return displayMode
}

// 与 apps/web 的同名函数保持一致，避免两套聊天界面显示不同耗时。
export function formatExecutionDuration(durationMs: number) {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`
}

export function getExecutionDurationMs({
  messages,
  isStreaming,
  now = Date.now(),
}: {
  messages: ChatMessage[]
  isStreaming: boolean
  now?: number
}) {
  const knownDuration = messages.reduce(
    (total, message) => {
      if (typeof message.duration_ms === "number" && message.duration_ms > 0) {
        return total + message.duration_ms
      }
      return (
        total +
        (message.tool_calls ?? []).reduce(
          (toolTotal, toolCall) =>
            toolTotal +
            (typeof toolCall.duration_ms === "number" && toolCall.duration_ms > 0
              ? toolCall.duration_ms
              : 0),
          0,
        )
      )
    },
    0,
  )
  if (!isStreaming) return knownDuration

  const startedAt = messages
    .map((message) => (message.timestamp ? Date.parse(message.timestamp) : Number.NaN))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b)[0]
  if (startedAt === undefined) return knownDuration
  return Math.max(knownDuration, now - startedAt)
}

// 与 apps/web 的同名函数保持一致。
function findLastToolStatusIndex(
  messages: ChatMessage[],
  status: "error" | "cancelled",
) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if ((messages[index].tool_calls ?? []).some((toolCall) => toolCall.status === status)) {
      return index
    }
  }
  return -1
}

// 与 apps/web 的同名函数保持一致：只把当前未回答的问题标成等待输入。
function executionSummaryLabel({
  messages,
  isStreaming,
  durationMs,
  sessionStatus,
  askAnswers,
}: {
  messages: ChatMessage[]
  isStreaming: boolean
  durationMs: number
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
}) {
  if (isStreaming) {
    return durationMs > 0
      ? `执行中 · 已用时 ${formatExecutionDuration(durationMs)}`
      : "执行中"
  }
  if (
    sessionStatus === "waiting_for_input" &&
    messages.some((message) =>
      (message.tool_calls ?? []).some(
        (toolCall) =>
          formatToolName(toolCall.name) === "AskUserQuestion" &&
          toolCall.status === "awaiting_answer" &&
          !askAnswers?.[toolCall.id],
      ),
    )
  ) {
    return "等待输入"
  }
  if (messages.some((message) => message.status === "failed")) return "执行失败"
  if (messages.some((message) => message.status === "interrupted")) return "执行已中断"

  const completedLabel = durationMs > 0
    ? `执行完成 ${formatExecutionDuration(durationMs)}`
    : "执行完成"
  const lastErrorIndex = findLastToolStatusIndex(messages, "error")
  if (lastErrorIndex >= 0) {
    return messages.slice(lastErrorIndex + 1).some((message) => Boolean(getMessageText(message)))
      ? `${completedLabel} · 部分步骤失败`
      : "执行失败"
  }
  const lastCancelledIndex = findLastToolStatusIndex(messages, "cancelled")
  if (lastCancelledIndex >= 0) {
    return messages.slice(lastCancelledIndex + 1).some((message) => Boolean(getMessageText(message)))
      ? `${completedLabel} · 部分步骤未完成`
      : "执行已中断"
  }
  return completedLabel
}

/** 一轮助手回复：执行过程默认折叠，最终正文始终显示在摘要下方。 */
export function AssistantTurnBlock({
  messages,
  turnKey,
  isStreaming = false,
  askAnswers,
  onAnswer,
  sessionStatus,
  toolCallRenderer,
  sessionId,
}: Props) {
  const hasInterrupted = messages.some((message) => message.status === "interrupted")
  const finalMessage = getLastTextMessage(messages)
  const hasExecutionProcess = messages.some(
    (message) => message.reasoning || (message.tool_calls?.length ?? 0) > 0,
  )
  const latestReasoningIndex = isStreaming
    ? findLatestReasoningMessageIndex(messages)
    : -1
  const hasActionableToolCall = messages.some((message) =>
    (message.tool_calls ?? []).some(
      (toolCall) => toolCall.status === "error" || toolCall.status === "cancelled",
    ),
  )
  const questionToolCalls = messages.flatMap((message) =>
    (message.tool_calls ?? []).filter(
      (toolCall) => formatToolName(toolCall.name) === "AskUserQuestion",
    ),
  )
  const displayModeMemoryKey = `${sessionId ?? "session"}:${turnKey ?? messages[0]?.entry_id ?? "turn"}`
  const [displayMode, setDisplayMode] = useState<TurnDisplayMode>(
    () =>
      turnDisplayModeMemory.get(displayModeMemoryKey) ??
      (hasActionableToolCall ? "detail" : "compact"),
  )
  const wasStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (
      wasStreamingRef.current &&
      !isStreaming &&
      !turnDisplayModeMemory.has(displayModeMemoryKey)
    ) {
      setDisplayMode(hasActionableToolCall ? "detail" : "compact")
    }
    wasStreamingRef.current = isStreaming
  }, [displayModeMemoryKey, hasActionableToolCall, isStreaming])
  const effectiveMode = resolveTurnDisplayMode({ isStreaming, displayMode })
  const executionDurationMs = getExecutionDurationMs({ messages, isStreaming })
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    if (!isStreaming) return
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [isStreaming])
  const liveExecutionDurationMs = isStreaming
    ? getExecutionDurationMs({ messages, isStreaming, now: clock })
    : executionDurationMs

  if (!hasExecutionProcess) {
    return (
      <div className="blade-chat-assistant-turn flex flex-col gap-3">
        {hasInterrupted && (
          <div className="ml-4 w-fit rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
            已中断
          </div>
        )}
        {messages.map((message, index) => {
          const text = getMessageText(message)
          return text ? (
            <div
              key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
              className="flex flex-col gap-3"
            >
              <AssistantText
                message={message}
                sessionId={sessionId}
                streaming={isStreaming && index === messages.length - 1}
              />
            </div>
          ) : null
        })}
        {isStreaming && !finalMessage ? <Shimmer className="ml-4">正在生成...</Shimmer> : null}
      </div>
    )
  }

  return (
    <div className="blade-chat-assistant-turn flex flex-col gap-3">
      {hasInterrupted && (
        <div className="ml-4 w-fit rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
          已中断
        </div>
      )}
      <button
        type="button"
        onClick={() => {
          const nextMode = displayMode === "detail" ? "compact" : "detail"
          setDisplayMode(nextMode)
          turnDisplayModeMemory.set(displayModeMemoryKey, nextMode)
        }}
        aria-expanded={effectiveMode === "detail"}
        aria-label={effectiveMode === "detail" ? "收起执行过程" : "展开执行过程"}
        data-testid="assistant-execution-summary"
        className="flex min-h-12 w-full shrink-0 select-none items-center gap-3 border-b border-[hsl(var(--border)/0.75)] px-1 py-2 text-left text-[13px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <span
          className="grid size-8 shrink-0 place-items-center rounded-full bg-[hsl(var(--muted)/0.55)] text-[hsl(var(--foreground))]"
          aria-hidden="true"
        >
          <Bot size={17} />
        </span>
        <span className="min-w-0 flex-1 font-medium text-[hsl(var(--foreground))]">
          {executionSummaryLabel({
            messages,
            isStreaming,
            durationMs: liveExecutionDurationMs,
            sessionStatus,
            askAnswers,
          })}
        </span>
        <ChevronRight
          size={16}
          className={cn(
            "shrink-0 transition-transform",
            effectiveMode === "detail" && "rotate-90",
          )}
          aria-hidden="true"
        />
      </button>
      {effectiveMode === "detail" ? (
        <div className="ml-1.5 flex flex-col gap-3 border-l-2 border-[hsl(var(--border))] pl-2">
          {messages.map((message, index) => {
            const isLast = index === messages.length - 1
            const streamingThis = isStreaming && isLast
            const text = getMessageText(message)
            const toolCalls = (message.tool_calls ?? []).filter(
              (toolCall) => formatToolName(toolCall.name) !== "AskUserQuestion",
            )
            const showReasoning =
              !!message.reasoning && (!isStreaming || index === latestReasoningIndex)

            return (
              <div
                key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
                className="flex flex-col gap-3"
              >
                {showReasoning && message.reasoning ? (
                  <ThinkingBlock reasoning={message.reasoning} isStreaming={streamingThis && !text} />
                ) : null}
                {text && message !== finalMessage ? (
                  <AssistantText message={message} sessionId={sessionId} streaming={streamingThis} />
                ) : null}
                {toolCalls.length > 0 ? (
                  <div className="flex flex-col gap-2">
                    {toolCalls.map((toolCall) =>
                      formatToolName(toolCall.name) === "Agent" ? (
                        <AgentLoopBlock key={toolCall.id} toolCall={toolCall} />
                      ) : (
                        <ToolCallBlock
                          key={toolCall.id}
                          toolCall={toolCall}
                          answerData={askAnswers?.[toolCall.id]}
                          onAnswer={onAnswer}
                          answered={sessionStatus !== "waiting_for_input"}
                          sessionStatus={sessionStatus}
                          renderer={toolCallRenderer}
                        />
                      ),
                    )}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
      {finalMessage ? (
        <AssistantText
          message={finalMessage}
          sessionId={sessionId}
          streaming={isStreaming && finalMessage === messages[messages.length - 1]}
        />
      ) : null}
      {questionToolCalls.map((toolCall) => (
        <ToolCallBlock
          key={toolCall.id}
          toolCall={toolCall}
          answerData={askAnswers?.[toolCall.id]}
          onAnswer={onAnswer}
          answered={sessionStatus !== "waiting_for_input"}
          sessionStatus={sessionStatus}
          renderer={toolCallRenderer}
        />
      ))}
    </div>
  )
}

function AssistantText({
  message,
  sessionId,
  streaming,
}: {
  message: ChatMessage
  sessionId?: string
  streaming: boolean
}) {
  return (
    <div className="blade-chat-assistant-text text-[15px] leading-8 text-[hsl(var(--foreground))]">
      <MarkdownContent
        mode={streaming ? "streaming" : "static"}
        className="blade-chat-prose"
        sessionId={sessionId}
      >
        {getMessageText(message)}
      </MarkdownContent>
    </div>
  )
}
